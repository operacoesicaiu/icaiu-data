const GoogleSheets = require("../../google/sheets");
const { createIdPageTracker } = require("../../lib/page-progress");
const formatPublicError = require("../../lib/public-error");
const {
  addDays,
  isoDay,
  startOfMonth,
  today: saoPauloToday,
} = require("../../lib/sao-paulo-date");
const createZohoClient = require("../api");
const { extractZohoRecords } = require("../response");
const {
  digitsToNumber,
  toDateCell,
  toDateTimeCell,
  toMonthCell,
  toTimeCell,
} = require("./value-types");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function secureLog(message, isError = false) {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [${isError ? "ERROR" : "INFO"}] ${message}`);
}

function formatZohoValue(value) {
  if (value === null || value === undefined || value === "") return "";
  if (Array.isArray(value)) {
    return value.map((item) =>
      typeof item === "object" ? item.display_value || item.ID || "" : item,
    ).join(", ");
  }
  if (typeof value === "object") {
    return String(value.display_value || value.ID || "");
  }
  return String(value);
}

function formatZohoDate(date) {
  return `${String(date.getUTCDate()).padStart(2, "0")}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

function positiveIntegerOption(value, fallback, name) {
  const candidate = value === undefined || value === null || value === ""
    ? fallback
    : Number(value);
  if (!Number.isInteger(candidate) || candidate < 1) {
    throw new Error(`${name} precisa ser inteiro >= 1`);
  }
  return candidate;
}

function parseIsoDayOption(value, name) {
  const text = String(value || "").trim();
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error(`${name} precisa usar YYYY-MM-DD`);
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  if (isoDay(date) !== text) throw new Error(`${name} invalida`);
  return date;
}

function booleanOption(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "sim"].includes(normalized)) return true;
  if (["0", "false", "no", "nao", "não"].includes(normalized)) return false;
  throw new Error(`${name} precisa ser true ou false`);
}

function resolveSchedulingWindow(env = process.env, now = new Date()) {
  const startValue = String(
    env.ZOHO_SCHEDULING_SHEETS_START_DATE || "",
  ).trim();
  const endValue = String(env.ZOHO_SCHEDULING_SHEETS_END_DATE || "").trim();
  const daysValue = String(env.ZOHO_SCHEDULING_SHEETS_DAYS || "").trim();
  const today = saoPauloToday(now);

  let startDate;
  let endDate;
  let mode;
  if (startValue || endValue) {
    if (!startValue || !endValue) {
      throw new Error(
        "ZOHO_SCHEDULING_SHEETS_START_DATE e ZOHO_SCHEDULING_SHEETS_END_DATE devem ser informadas juntas",
      );
    }
    mode = "explicit";
    startDate = parseIsoDayOption(
      startValue,
      "ZOHO_SCHEDULING_SHEETS_START_DATE",
    );
    endDate = parseIsoDayOption(
      endValue,
      "ZOHO_SCHEDULING_SHEETS_END_DATE",
    );
  } else if (daysValue) {
    mode = "completed-days";
    const days = positiveIntegerOption(
      daysValue,
      1,
      "ZOHO_SCHEDULING_SHEETS_DAYS",
    );
    startDate = addDays(today, -days);
    endDate = addDays(today, -1);
  } else {
    // Mantem o intervalo historico quando nenhuma parametrizacao e fornecida.
    mode = "historical-default";
    startDate = startOfMonth(today, -1);
    endDate = today;
  }

  if (startDate > endDate) {
    throw new Error("Janela Zoho Scheduling esta invertida");
  }
  if (mode !== "historical-default" && endDate >= today) {
    throw new Error(
      "ZOHO_SCHEDULING_SHEETS_END_DATE precisa ser anterior a hoje",
    );
  }
  return {
    mode,
    days: Math.round((endDate - startDate) / 86400000) + 1,
    startDate,
    endDate,
    startDay: isoDay(startDate),
    endDay: isoDay(endDate),
  };
}

function buildSchedulingCriteria(window) {
  return (
    `(Data_e_hora_de_in_cio_do_servi_o >= "${formatZohoDate(window.startDate)} 00:00:00" && ` +
    `Data_e_hora_de_in_cio_do_servi_o <= "${formatZohoDate(window.endDate)} 23:59:59")`
  );
}

function parseSheetDate(value) {
  const text = String(value || "").replace(/^'/, "").split(" ")[0];
  let match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (match) return new Date(Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1])));
  match = text.match(/^(\d{1,2})\/([A-Za-z]{3})\/(\d{4})$/);
  if (match) {
    const month = MONTHS.indexOf(match[2]);
    if (month >= 0) return new Date(Date.UTC(Number(match[3]), month, Number(match[1])));
  }
  match = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (match) {
    const month = MONTHS.indexOf(match[2]);
    if (month >= 0) return new Date(Date.UTC(Number(match[3]), month, Number(match[1])));
  }
  return null;
}

function applySchedulingTypes(row) {
  if (!Array.isArray(row) || row.length !== 34) {
    throw new Error("Zoho Scheduling gerou linha com largura diferente de 34");
  }
  const typed = [...row];
  // Keep the ERP order code as text so Google Sheets does not round long IDs.
  typed[0] = GoogleSheets.textCell(typed[0]);
  typed[3] = GoogleSheets.textCell(typed[3]);
  typed[4] = toDateTimeCell(typed[4], { pattern: "dd-mm-yyyy hh:mm" });
  typed[5] = toDateTimeCell(typed[5], { pattern: "dd-mm-yyyy hh:mm" });
  typed[12] = toDateTimeCell(typed[12], { pattern: "dd/MM/yyyy HH:mm:ss" });
  typed[16] = GoogleSheets.textCell(typed[16]);
  typed[17] = toDateCell(typed[17], { pattern: "dd/MM/yyyy" });
  typed[18] = toTimeCell(typed[18], { pattern: "HH:mm:ss" });
  typed[19] = toDateCell(typed[19], { pattern: "dd/MM/yyyy" });
  typed[20] = toTimeCell(typed[20], { pattern: "HH:mm:ss" });
  typed[33] = toMonthCell(typed[33], { pattern: "mm/yyyy" });
  return typed;
}

function normalizeSchedulingPhone(value) {
  const phone = String(value ?? "");
  return phone.startsWith("+") ? phone.slice(1) : phone;
}

function dedupeZohoRecordsById(records) {
  const unique = new Map();
  for (const record of records) {
    if (record?.ID === undefined || record?.ID === null || record?.ID === "") {
      throw new Error("Zoho Scheduling retornou registro sem ID");
    }
    unique.set(String(record.ID), record);
  }
  return [...unique.values()];
}

function normalizeDictionaryKey(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("pt-BR");
}

function isSystemCollaboratorLabel(value) {
  return normalizeDictionaryKey(value).startsWith("integracao api -");
}

function prepareCollaboratorDictionary(dictionaryRows, collaboratorNames) {
  const dictionary = new Map();
  const aliases = [];
  for (const row of dictionaryRows.slice(1)) {
    const name = String(row?.[0] ?? "").trim();
    if (!name) continue;
    const key = normalizeDictionaryKey(name);
    if (dictionary.has(key)) {
      throw new Error("Dicionario possui nome completo duplicado apos normalizacao");
    }
    // Attribution and dashboard labels must retain the full source name. A
    // short display alias can merge distinct collaborators with the same name.
    dictionary.set(key, name);
    for (const alias of row.slice(1)) {
      const aliasText = String(alias ?? "").trim();
      const aliasKey = normalizeDictionaryKey(aliasText);
      if (aliasKey && aliasKey !== key) aliases.push({ aliasKey, name });
    }
  }
  for (const { aliasKey, name } of aliases) {
    if (dictionary.has(aliasKey) && dictionary.get(aliasKey) !== name) {
      throw new Error("Dicionario possui apelido ambiguo entre colaboradores");
    }
    dictionary.set(aliasKey, name);
  }

  const additions = [];
  const seen = new Set();
  for (const rawName of collaboratorNames) {
    const name = String(rawName ?? "").trim().replace(/\s+/g, " ");
    const key = normalizeDictionaryKey(name);
    if (!key || isSystemCollaboratorLabel(name) || dictionary.has(key) || seen.has(key)) continue;
    seen.add(key);
    dictionary.set(key, name);
    // Never infer identity from a first name: keep the full Zoho value in both
    // columns so same-first-name collaborators remain distinguishable.
    additions.push([name, name, ""]);
  }
  return { dictionary, additions };
}

function buildSalesCollaboratorMap(rosterRecords, dictionaryRows = []) {
  const eligible = new Map();
  const fullNames = new Set();
  const add = (value, fullName) => {
    const key = normalizeDictionaryKey(value);
    if (!key) return;
    const existing = eligible.get(key);
    if (existing && existing !== fullName) {
      throw new Error("Cadastro Zoho possui nome de atendente ambiguo");
    }
    eligible.set(key, fullName);
  };
  for (const record of Array.isArray(rosterRecords) ? rosterRecords : []) {
    if (normalizeDictionaryKey(record?.Setor) !== "atendimento") continue;
    const fullName = formatZohoValue(record?.Nome_do_t_cnico).trim().replace(/\s+/g, " ");
    if (!fullName) continue;
    fullNames.add(fullName);
    add(fullName, fullName);
  }
  for (const row of Array.isArray(dictionaryRows) ? dictionaryRows.slice(1) : []) {
    const fullName = String(row?.[0] ?? "").trim().replace(/\s+/g, " ");
    if (!fullNames.has(fullName)) continue;
    for (const alias of row.slice(1)) add(alias, fullName);
  }
  return eligible;
}

function eligibleSalesNames(rosterRecords) {
  return (Array.isArray(rosterRecords) ? rosterRecords : [])
    .filter((record) => normalizeDictionaryKey(record?.Setor) === "atendimento")
    .map((record) => formatZohoValue(record?.Nome_do_t_cnico).trim().replace(/\s+/g, " "))
    .filter(Boolean);
}

function assertNonEmptyWindowReplacement({
  incomingCount,
  existingValues,
  startDate,
  endDate,
  allowEmpty,
}) {
  if (incomingCount > 0 || allowEmpty) return;
  const existingCount = (Array.isArray(existingValues) ? existingValues : [])
    .filter((row) => {
      const date = parseSheetDate(row?.[0]);
      return date && date >= startDate && date <= endDate;
    }).length;
  if (existingCount > 0) {
    throw new Error(
      `Zoho Scheduling retornou zero registros para uma janela que possui ${existingCount} linhas; substituicao cancelada`,
    );
  }
}

function resolveSchedulingConfig(env = process.env) {
  return {
    accountOwner: env.ZOHO_ACCOUNT_OWNER,
    appName: env.ZOHO_SCHEDULING_APP_NAME || env.ZOHO_APP_NAME,
    reportName: env.ZOHO_SCHEDULING_REPORT_NAME || env.ZOHO_REPORT_NAME,
    spreadsheetId:
      env.ZOHO_SCHEDULING_SPREADSHEET_ID || env.REPORT_SPREADSHEET_ID,
    sheetName: env.ZOHO_SCHEDULING_SHEET_NAME || env.REPORT_SHEET_NAME,
    columnMapping:
      env.ZOHO_SCHEDULING_COLUMN_MAPPING || env.REPORT_COLUMN_MAPPING,
    googleToken: env.GOOGLE_TOKEN,
  };
}

async function run() {
  try {
    const config = resolveSchedulingConfig(process.env);
    if (
      !config.accountOwner ||
      !config.appName ||
      !config.reportName ||
      !config.spreadsheetId ||
      !config.sheetName ||
      !config.googleToken ||
      !config.columnMapping
    ) {
      throw new Error("Variaveis obrigatorias do Zoho Scheduling Sheets ausentes");
    }

    const mapping = JSON.parse(config.columnMapping);
    if (!Array.isArray(mapping) || mapping.length !== 15) {
      throw new Error(
        "ZOHO_SCHEDULING_COLUMN_MAPPING precisa ter exatamente 15 campos",
      );
    }

    const sheets = new GoogleSheets({
      spreadsheetId: config.spreadsheetId,
      accessToken: config.googleToken,
    });
    const currentHeader = (await sheets.getValues(`'${config.sheetName}'!A1:AH1`))[0];
    if (!currentHeader || currentHeader.length !== 34) {
      throw new Error("Cabecalho do Zoho Scheduling precisa ter 34 colunas (A:AH)");
    }

    const window = resolveSchedulingWindow(process.env);
    const { startDate, endDate } = window;
    const criteria = buildSchedulingCriteria(window);
    secureLog(
      `Sincronizando intervalo ${window.startDay} a ${window.endDay} (${window.mode}).`,
    );

    const zoho = await createZohoClient();
    const zohoRecords = [];
    let fromIndex = 1;
    let pages = 0;
    const pageTracker = createIdPageTracker({
      source: "Zoho agendamentos Sheets",
      idOf: (record) => record?.ID,
    });
    const maxPages = Number(process.env.ZOHO_MAX_PAGES || 10000);
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      throw new Error("ZOHO_MAX_PAGES precisa ser inteiro >= 1");
    }

    while (true) {
      if (++pages > maxPages) throw new Error("Zoho excedeu o limite seguro de paginas");
      let response;
      try {
        response = await zoho.get(
          `https://creator.zoho.com/api/v2/${config.accountOwner}/${config.appName}/report/${config.reportName}`,
          { params: { from: fromIndex, limit: 200, criteria } },
        );
      } catch (error) {
        if (Number(error.providerCode) === 3100) break;
        throw error;
      }
      const data = extractZohoRecords(response, "agendamentos Sheets");
      if (!data.length) break;
      pageTracker.observe(dedupeZohoRecordsById(data));
      zohoRecords.push(...data);
      if (data.length < 200) break;
      fromIndex += 200;
    }

    const uniqueZohoRecords = dedupeZohoRecordsById(zohoRecords);
    const rosterRecords = [];
    let rosterFrom = 1;
    while (true) {
      const response = await zoho.get(
        `https://creator.zoho.com/api/v2/${config.accountOwner}/${config.appName}/report/Cadastro_de_T_cnico_Report`,
        { params: { from: rosterFrom, limit: 200 } },
      );
      const page = extractZohoRecords(response, "cadastro de colaboradores Zoho");
      rosterRecords.push(...page);
      if (page.length < 200) break;
      rosterFrom += 200;
    }
    let dictionaryRows = await sheets.getValues("'Dicionário'!A:C");
    const newSellers = prepareCollaboratorDictionary(
      dictionaryRows,
      eligibleSalesNames(rosterRecords),
    ).additions;
    if (newSellers.length) {
      const latestRows = await sheets.getValues("'Dicionário'!A:C");
      const pending = prepareCollaboratorDictionary(
        latestRows,
        newSellers.map(([name]) => name),
      ).additions;
      if (pending.length) {
        await sheets.appendValues("'Dicionário'!A:C", pending);
        dictionaryRows = await sheets.getValues("'Dicionário'!A:C");
        const saved = new Set(dictionaryRows.slice(1).map((row) => normalizeDictionaryKey(row?.[0])));
        if (pending.some(([name]) => !saved.has(normalizeDictionaryKey(name)))) {
          throw new Error("Nao foi possivel confirmar novo vendedor no Dicionario");
        }
        secureLog(`Dicionario atualizado com ${pending.length} novo(s) vendedor(es) do setor Atendimento.`);
      } else {
        dictionaryRows = latestRows;
      }
    }
    const dictionary = buildSalesCollaboratorMap(rosterRecords, dictionaryRows);
    const countMap = {};
    for (const record of uniqueZohoRecords) {
      const valueM = formatZohoValue(record[mapping[12]]);
      const dayM = valueM.split(" ")[0] || "";
      const key = `${formatZohoValue(record[mapping[2]])}|${dayM}`;
      countMap[key] = (countMap[key] || 0) + 1;
    }

    const finalData = uniqueZohoRecords.map((record) => {
      const row = mapping.map((field) => formatZohoValue(record[field]));
      let [A, B, C, D, E, F, G, , , , , , M, N, O] = row;
      A = normalizeSchedulingPhone(A);
      if (F && F.includes(":") && !F.includes("-") && !F.includes("/")) {
        const datePart = (E || "").split(" ")[0];
        if (datePart) F = `${datePart} ${F}`;
      }

      const dayM = (M || "").split(" ")[0] || "";
      const dayE = (E || "").split(" ")[0] || "";
      const columnR = dayM.split("-").join("/");
      const columnT = dayE.split("-").join("/");
      const typedColumnT = toDateCell(dayE);
      const serialT = typedColumnT === "" ? "" : Math.floor(Number(typedColumnT));

      row[0] = A;
      row[3] = D;
      row[5] = F;
      return applySchedulingTypes([
        ...row,
        dictionary.get(normalizeDictionaryKey(N)) || "",
        `${serialT}${D}`,
        columnR,
        (M || "").split(" ")[1] || "",
        columnT,
        (E || "").split(" ")[1] || "",
        G === "Novo serviço" ? 1 : 0,
        G === "Avaliação Store" ? 1 : 0,
        G === "Retirada" ? 1 : 0,
        G === "Garantia" ? 1 : 0,
        countMap[`${C}|${dayM}`] === 1 ? 1 : 0,
        1,
        B === "Cliente realizou o serviço" ? 1 : 0,
        O === "Cliente reagendou" ? 0 : 1,
        B === "Cliente faltou" ? 1 : 0,
        B === "Cliente cancelou o serviço" && O !== "Cliente reagendou" ? 1 : 0,
        B === "Cliente realizou o serviço" ? 1 : 0,
        0,
        columnR.includes("/") ? `${columnR.split("/")[1]}/${columnR.split("/")[2]}` : "",
      ]);
    });
    if (finalData.some((row) => row.length !== 34)) {
      throw new Error("Zoho Scheduling gerou linha com largura diferente de 34");
    }

    if (!finalData.length) {
      const escapedSheetName = config.sheetName.replace(/'/g, "''");
      const existingDates = await sheets.getValues(
        `'${escapedSheetName}'!T2:T`,
      );
      assertNonEmptyWindowReplacement({
        incomingCount: 0,
        existingValues: existingDates,
        startDate,
        endDate,
        allowEmpty: booleanOption(
          process.env.ZOHO_SCHEDULING_SHEETS_ALLOW_EMPTY_REPLACEMENT,
          false,
          "ZOHO_SCHEDULING_SHEETS_ALLOW_EMPTY_REPLACEMENT",
        ),
      });
    }

    const result = await sheets.replaceRows({
      sheetTitle: config.sheetName,
      columnRange: "A:AH",
      header: currentHeader,
      newRows: finalData,
      matchColumnIndexes: [19],
      shouldReplace: (row) => {
        const date = parseSheetDate(row[19]);
        return date && date >= startDate && date <= endDate;
      },
    });
    secureLog(`Sincronizacao concluida: removidas=${result.removed}; inseridas=${result.inserted}`);
  } catch (error) {
    secureLog(`Falha na sincronizacao: ${formatPublicError(error)}`, true);
    throw error;
  }
}

run.applySchedulingTypes = applySchedulingTypes;
run.normalizeSchedulingPhone = normalizeSchedulingPhone;
run.resolveSchedulingWindow = resolveSchedulingWindow;
run.resolveSchedulingConfig = resolveSchedulingConfig;
run.buildSchedulingCriteria = buildSchedulingCriteria;
run.dedupeZohoRecordsById = dedupeZohoRecordsById;
run.normalizeDictionaryKey = normalizeDictionaryKey;
run.isSystemCollaboratorLabel = isSystemCollaboratorLabel;
run.prepareCollaboratorDictionary = prepareCollaboratorDictionary;
run.buildSalesCollaboratorMap = buildSalesCollaboratorMap;
run.eligibleSalesNames = eligibleSalesNames;
run.assertNonEmptyWindowReplacement = assertNonEmptyWindowReplacement;
module.exports = run;

if (require.main === module) {
  run().catch(() => {
    process.exitCode = 1;
  });
}
