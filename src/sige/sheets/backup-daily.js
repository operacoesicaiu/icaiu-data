const GoogleSheets = require("../../google/sheets");

const BACKUP_SHEET = "Backup Diario";
const SUMMARY_SHEET = "Resumo Mensal por Vendedor";
const BACKUP_HEADER = [
  "Responsável",
  "Venda de novos serviços",
  "Venda de retiradas",
  "Valor total",
  "Backup",
];
const CASE_INSENSITIVE_SUMMARY_FORMULA =
  "=LET(names;FILTER(R11:R;U11:U<>0;COUNTIF(P:P;R11:R)=0);SORTN(names;ROWS(names);2;LOWER(names);TRUE))";
const LEGACY_SUMMARY_FORMULA =
  '=UNIQUE(FILTER(R11:R;U11:U<>0;COUNTIF(P:P;R11:R)=0))';

function normalizeName(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("pt-BR");
}

function buildCanonicalizer(dictionaryRows = []) {
  const candidates = new Map();
  for (const row of dictionaryRows.slice(1)) {
    const canonical = String(row?.[0] ?? "").trim();
    if (!canonical) continue;
    for (const alias of row.slice(0, 3)) {
      const key = normalizeName(alias);
      if (!key) continue;
      if (!candidates.has(key)) candidates.set(key, new Set());
      candidates.get(key).add(canonical);
    }
  }

  return (value) => {
    const original = String(value ?? "").trim().replace(/\s+/g, " ");
    if (!original) return "";
    const matches = candidates.get(normalizeName(original));
    return matches?.size === 1 ? [...matches][0] : original;
  };
}

function parseSheetAmount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  let text = String(value ?? "").trim().replace(/R\$/gi, "").replace(/\s/g, "");
  if (!text) return 0;
  if (text.includes(",")) text = text.replace(/\./g, "").replace(",", ".");
  const amount = Number(text);
  if (!Number.isFinite(amount)) throw new Error(`Valor numerico invalido no Faturamento: ${value}`);
  return amount;
}

function formatAmount(value) {
  const fixed = (Math.round((value + Number.EPSILON) * 100) / 100).toFixed(2);
  const [whole, fraction] = fixed.split(".");
  return `R$ ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${fraction}`;
}

function datePartsInSaoPaulo(date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function currentBackupDate(date = new Date()) {
  const parts = datePartsInSaoPaulo(date);
  return `${parts.day}/${parts.month}/${parts.year}`;
}

function currentMonth(date = new Date()) {
  const parts = datePartsInSaoPaulo(date);
  return `${parts.month}/${parts.year}`;
}

function aggregateMonthRows(rows, month, canonicalize = (value) => String(value ?? "").trim()) {
  const totals = new Map();
  for (const row of rows) {
    if (String(row?.[5] ?? "").trim() !== month) continue;
    for (const [nameIndex, amountIndex] of [[0, 1], [3, 4]]) {
      const rawName = String(row?.[nameIndex] ?? "").trim();
      const name = canonicalize(rawName);
      if (!name || normalizeName(name) === "sem vendedor") continue;
      const amount = parseSheetAmount(row?.[amountIndex]);
      if (amount === 0) continue;
      const key = normalizeName(name);
      const current = totals.get(key) || { name, newServices: 0, withdrawals: 0 };
      if (nameIndex === 0) current.newServices += amount;
      else current.withdrawals += amount;
      if (!current.name || name.length > current.name.length) current.name = name;
      totals.set(key, current);
    }
  }
  return [...totals.values()]
    .filter((row) => row.newServices !== 0 || row.withdrawals !== 0)
    .sort((a, b) => normalizeName(a.name).localeCompare(normalizeName(b.name), "pt-BR"))
    .map((row) => [
      row.name,
      formatAmount(row.newServices),
      formatAmount(row.withdrawals),
      formatAmount(row.newServices + row.withdrawals),
    ]);
}

function numericSnapshotValues(row) {
  return [1, 2, 3].map((index) => parseSheetAmount(row?.[index]));
}

function findExactDuplicateSnapshotRows(rows, canonicalize = (value) => String(value ?? "").trim()) {
  const firstByKey = new Map();
  const duplicates = [];
  rows.forEach((row, index) => {
    const date = String(row?.[4] ?? "").trim();
    const name = canonicalize(row?.[0]);
    if (!date || !name) return;
    const key = `${date}\u0000${normalizeName(name)}`;
    const amounts = numericSnapshotValues(row);
    const previous = firstByKey.get(key);
    if (!previous) {
      firstByKey.set(key, { index, amounts });
      return;
    }
    const sameAmounts = amounts.every(
      (amount, amountIndex) => Math.abs(amount - previous.amounts[amountIndex]) < 0.005,
    );
    if (sameAmounts) duplicates.push(index + 2);
  });
  return duplicates;
}

async function installCaseInsensitiveSummaryFormula(sheets, sheetIds) {
  const sheetId = sheetIds[SUMMARY_SHEET];
  if (sheetId === undefined) throw new Error(`Aba nao encontrada: ${SUMMARY_SHEET}`);
  const oldFormulaRows = await sheets.getValuesBatch(
    [`'${SUMMARY_SHEET}'!A10`],
    { valueRenderOption: "FORMULA" },
  );
  const oldFormulaCell = oldFormulaRows?.[0]?.[0];
  const oldFormula = Array.isArray(oldFormulaCell) ? oldFormulaCell[0] : oldFormulaCell || "";
  const changed = oldFormula !== CASE_INSENSITIVE_SUMMARY_FORMULA;

  const update = (formula) => sheets.batchUpdate([{
    updateCells: {
      range: {
        sheetId,
        startRowIndex: 9,
        endRowIndex: 10,
        startColumnIndex: 0,
        endColumnIndex: 1,
      },
      rows: [{ values: [{ userEnteredValue: { formulaValue: formula } }] }],
      fields: "userEnteredValue",
    },
  }], { idempotent: false });

  await update(CASE_INSENSITIVE_SUMMARY_FORMULA);
  try {
    const result = await sheets.getValues(`'${SUMMARY_SHEET}'!A10:A500`);
    const names = result.map((row) => String(row?.[0] ?? "").trim()).filter(Boolean);
    const keys = names.map(normalizeName);
    const [blockedRows, helperRows] = await Promise.all([
      sheets.getValues(`'${SUMMARY_SHEET}'!P:P`),
      sheets.getValues(`'${SUMMARY_SHEET}'!R11:U`),
    ]);
    const blocked = new Set(
      blockedRows.map((row) => normalizeName(row?.[0])).filter(Boolean),
    );
    const expectedKeys = new Set(
      helperRows
        .filter((row) => String(row?.[0] ?? "").trim() && parseSheetAmount(row?.[3]) !== 0)
        .map((row) => normalizeName(row[0]))
        .filter((key) => !blocked.has(key)),
    );
    const actualKeys = new Set(keys);
    const sameKeys = actualKeys.size === expectedKeys.size &&
      [...expectedKeys].every((key) => actualKeys.has(key));
    const valid = names.length > 1 && sameKeys &&
      !names.some((name) => /^#(REF|N\/A|VALUE|ERROR)!?/i.test(name)) &&
      new Set(keys).size === keys.length;
    if (!valid) throw new Error("lista retornada vazia, com erro ou nome repetido");
    return { changed, uniqueNames: names.length };
  } catch (error) {
    const restoreFormula = typeof oldFormula === "string" &&
      oldFormula.startsWith("=LET(names;FILTER(R11:R;U11:U<>0;COUNTIF(P:P;R11:R)=0);")
      ? LEGACY_SUMMARY_FORMULA
      : oldFormula;
    if (typeof restoreFormula === "string" && restoreFormula.startsWith("=")) {
      await update(restoreFormula);
    }
    throw new Error(`Validacao da lista sem nomes duplicados em Resumo Mensal falhou: ${error.message}`);
  }
}

async function removeExactHistoricalDuplicates(sheets, sheetIds, canonicalize) {
  const rows = await sheets.getValues(`'${BACKUP_SHEET}'!A2:E`);
  const duplicateRows = findExactDuplicateSnapshotRows(rows, canonicalize);
  if (!duplicateRows.length) return 0;
  const before = await sheets.getValues(`'${BACKUP_SHEET}'!A2:E`);
  if (JSON.stringify(rows) !== JSON.stringify(before)) {
    throw new Error("Backup Diario mudou antes da limpeza; exclusao cancelada");
  }
  const sheetId = sheetIds[BACKUP_SHEET];
  if (sheetId === undefined) throw new Error(`Aba nao encontrada: ${BACKUP_SHEET}`);
  const requests = [...duplicateRows].sort((a, b) => b - a).map((rowNumber) => ({
    deleteDimension: {
      range: {
        sheetId,
        dimension: "ROWS",
        startIndex: rowNumber - 1,
        endIndex: rowNumber,
      },
    },
  }));
  await sheets.batchUpdate(requests, { idempotent: false });
  const after = await sheets.getValues(`'${BACKUP_SHEET}'!A2:E`);
  const duplicateIndexes = new Set(duplicateRows.map((rowNumber) => rowNumber - 2));
  const expected = rows.filter((_, index) => !duplicateIndexes.has(index));
  if (JSON.stringify(after) !== JSON.stringify(expected)) {
    throw new Error("Validacao da limpeza de duplicados do Backup Diario falhou");
  }
  return duplicateRows.length;
}

async function readMonthRows(sheets, month) {
  const monthValues = await sheets.getValues("Faturamento!R2:R");
  const rowIndexes = monthValues.flatMap((row, index) =>
    String(row?.[0] ?? "").trim() === month ? [index + 2] : [],
  );
  if (!rowIndexes.length) throw new Error(`Nenhuma linha de Faturamento encontrada para ${month}`);
  const startRow = Math.min(...rowIndexes);
  const endRow = Math.max(...rowIndexes);
  const rows = await sheets.getValues(`Faturamento!M${startRow}:R${endRow}`);
  return rows.filter((row) => String(row?.[5] ?? "").trim() === month);
}

async function main() {
  const spreadsheetId = process.env.SIGE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error("SIGE_SPREADSHEET_ID ausente");
  const sheets = new GoogleSheets({
    spreadsheetId,
    accessToken: process.env.GOOGLE_TOKEN,
    tokenExpiresAt: Number(process.env.GOOGLE_TOKEN_EXPIRES_AT || 0),
  });
  const sheetIds = await sheets.getSheetIdByTitle();
  for (const title of [BACKUP_SHEET, SUMMARY_SHEET, "Faturamento", "Dicionário"]) {
    if (sheetIds[title] === undefined) throw new Error(`Aba nao encontrada: ${title}`);
  }
  const header = (await sheets.getValues(`'${BACKUP_SHEET}'!A1:E1`))[0] || [];
  if (BACKUP_HEADER.some((value, index) => header[index] !== value)) {
    throw new Error("Cabecalho Backup Diario invalido");
  }

  const dictionary = await sheets.getValues("'Dicionário'!A:C");
  const canonicalize = buildCanonicalizer(dictionary);
  const date = currentBackupDate();
  const month = currentMonth();
  const monthRows = await readMonthRows(sheets, month);
  const snapshotRows = aggregateMonthRows(monthRows, month, canonicalize)
    .map((row) => [...row, date]);
  if (!snapshotRows.length) throw new Error(`Nenhum colaborador atribuido encontrado em ${month}`);

  if (process.env.BACKUP_DAILY_DRY_RUN === "true") {
    const existingRows = await sheets.getValues(`'${BACKUP_SHEET}'!A2:E`);
    const duplicates = findExactDuplicateSnapshotRows(existingRows, canonicalize);
    console.log(JSON.stringify({
      dryRun: true,
      date,
      month,
      sourceRows: monthRows.length,
      collaborators: snapshotRows.length,
      totalAssigned: snapshotRows.reduce((sum, row) => sum + parseSheetAmount(row[3]), 0),
      historicalDuplicatesToRemove: duplicates.length,
      currentDateRowsToReplace: existingRows.filter((row) => String(row?.[4] ?? "").trim() === date).length,
      rows: snapshotRows,
    }));
    return;
  }

  const formula = await installCaseInsensitiveSummaryFormula(sheets, sheetIds);
  const historicalDuplicatesRemoved = await removeExactHistoricalDuplicates(
    sheets,
    sheetIds,
    canonicalize,
  );
  if (process.env.BACKUP_DAILY_REPAIR_HISTORY_ONLY === "true") {
    console.log(JSON.stringify({
      historyRepairOnly: true,
      historicalDuplicatesRemoved,
      summaryFormulaChanged: formula.changed,
      summaryNames: formula.uniqueNames ?? null,
    }));
    return;
  }
  const result = await sheets.replaceRows({
    sheetTitle: BACKUP_SHEET,
    columnRange: "A:E",
    header: BACKUP_HEADER,
    newRows: snapshotRows,
    shouldReplace: (row) => String(row?.[4] ?? "").trim() === date,
    matchColumnIndexes: [4],
  });
  console.log(JSON.stringify({
    date,
    month,
    sourceRows: monthRows.length,
    collaborators: snapshotRows.length,
    totalAssigned: snapshotRows.reduce((sum, row) => sum + parseSheetAmount(row[3]), 0),
    historicalDuplicatesRemoved,
    summaryFormulaChanged: formula.changed,
    summaryNames: formula.uniqueNames ?? null,
    rowsReplaced: result?.matched ?? null,
  }));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Falha no backup diário: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  BACKUP_HEADER,
  CASE_INSENSITIVE_SUMMARY_FORMULA,
  aggregateMonthRows,
  buildCanonicalizer,
  currentBackupDate,
  currentMonth,
  findExactDuplicateSnapshotRows,
  formatAmount,
  normalizeName,
  parseSheetAmount,
};
