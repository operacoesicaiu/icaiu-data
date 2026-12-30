const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CASE_INSENSITIVE_SUMMARY_FORMULA,
  aggregateMonthRows,
  buildCanonicalizer,
  currentBackupDate,
  currentMonth,
  findExactDuplicateSnapshotRows,
  normalizeName,
  parseSheetAmount,
} = require("../src/sige/sheets/backup-daily");

test("normaliza aliases do dicionario e grafias que diferem por caixa", () => {
  const canonicalize = buildCanonicalizer([
    ["Nome completo", "Nome", "Nome anterior"],
    ["Andressa de Oliveira Santos", "Andressa de Oliveira Santos", "Andressa"],
    ["Diana Maria da Silva", "Diana Maria da Silva", "Diana Maria"],
  ]);
  assert.equal(canonicalize("Andressa de oliveira santos"), "Andressa de Oliveira Santos");
  assert.equal(canonicalize("Diana Maria"), "Diana Maria da Silva");
  assert.equal(normalizeName("  DÍANA   MARIA "), "diana maria");
});

test("agrega vendedores e categorias uma vez, incluindo ajustes manuais e excluindo Sem vendedor", () => {
  const canonicalize = buildCanonicalizer([
    ["Nome completo", "Nome", "Nome anterior"],
    ["Mayara Andrade Oliveira dos Santos", "Mayara Andrade Oliveira dos Santos", "Mayara Andrade"],
    ["Andressa de Oliveira Santos", "Andressa de Oliveira Santos", "Andressa"],
  ]);
  const rows = [
    ["Mayara Andrade", "9049,4", "", "Sem vendedor", "0", "12/2026"],
    ["Andressa de Oliveira Santos", "13078,95", "", "Sem vendedor", "0", "12/2026"],
    ["Andressa de oliveira santos", "3549,8", "", "Sem vendedor", "0", "12/2026"],
    ["Sem vendedor", "400", "", "Sem vendedor", "200", "12/2026"],
    ["Mayara Andrade", "100", "", "Mayara Andrade", "50", "11/2026"],
  ];
  assert.deepEqual(aggregateMonthRows(rows, "12/2026", canonicalize), [
    ["Andressa de Oliveira Santos", "R$ 16.628,75", "R$ 0,00", "R$ 16.628,75"],
    ["Mayara Andrade Oliveira dos Santos", "R$ 9.049,40", "R$ 0,00", "R$ 9.049,40"],
  ]);
});

test("reconhece apenas duplicatas historicas com mesmo vendedor, dia e valores", () => {
  const canonicalize = buildCanonicalizer([
    ["Nome completo", "Nome", "Nome anterior"],
    ["Andressa de Oliveira Santos", "Andressa de Oliveira Santos", "Andressa"],
  ]);
  const rows = [
    ["Andressa de Oliveira Santos", "R$ 15.978,75", "R$ 0,00", "R$ 15.978,75", "29/12/2026"],
    ["Andressa de oliveira santos", "R$ 15.978,75", "R$ 0,00", "R$ 15.978,75", "29/12/2026"],
    ["Andressa de Oliveira Santos", "R$ 16.628,75", "R$ 0,00", "R$ 16.628,75", "30/12/2026"],
    ["Andressa de Oliveira Santos", "R$ 16.000,00", "R$ 0,00", "R$ 16.000,00", "29/12/2026"],
  ];
  assert.deepEqual(findExactDuplicateSnapshotRows(rows, canonicalize), [3]);
});

test("interpreta valores brasileiros e datas do calendario de Sao Paulo", () => {
  assert.equal(parseSheetAmount("R$ 1.234,56"), 1234.56);
  assert.equal(parseSheetAmount(9049.4), 9049.4);
  const date = new Date("2026-12-31T02:00:00.000Z");
  assert.equal(currentBackupDate(date), "30/12/2026");
  assert.equal(currentMonth(date), "12/2026");
});

test("formula do resumo remove duplicatas ignorando caixa sem trocar o nome exibido", () => {
  assert.match(CASE_INSENSITIVE_SUMMARY_FORMULA, /SORTN\(/);
  assert.match(CASE_INSENSITIVE_SUMMARY_FORMULA, /LOWER\(names\)/);
});
