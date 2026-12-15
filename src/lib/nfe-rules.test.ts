import assert from "node:assert/strict";
import test from "node:test";

import { validateNfeEmissionPayload } from "./nfe-rules.js";

function minimalNfePayload(overrides: Record<string, unknown> = {}) {
  return {
    ambiente: "homologacao",
    infNFe: {
      ide: {
        mod: 55,
        tpImp: 1,
        ...overrides
      }
    }
  };
}

function nfePayloadWithItem(
  ideOverrides: Record<string, unknown>,
  cfop: string
) {
  const payload = minimalNfePayload(ideOverrides);
  Object.assign(payload.infNFe, {
    det: [
      {
        prod: {
          CFOP: cfop
        }
      }
    ]
  });
  return payload;
}

test("NF-e aceita modelo 55 com DANFE A4 retrato", () => {
  const result = validateNfeEmissionPayload(minimalNfePayload());

  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
});

test("NF-e normaliza CNPJ do destinatario e rejeita CNPJ invalido", () => {
  const payload = minimalNfePayload();
  Object.assign(payload.infNFe, { dest: { CNPJ: "35.181.069/0001-43", xNome: "Cliente PJ" } });
  const valid = validateNfeEmissionPayload(payload);
  assert.equal(valid.ok, true);
  assert.equal((payload.infNFe as Record<string, any>).dest.CNPJ, "35181069000143");

  const invalidPayload = minimalNfePayload();
  Object.assign(invalidPayload.infNFe, { dest: { CNPJ: "35181069000144", xNome: "Cliente PJ" } });
  const invalid = validateNfeEmissionPayload(invalidPayload);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.issues.some((issue) => issue.code === "invalid_recipient_cnpj"), true);
});

test("NF-e bloqueia tipo de impressao DANFE fora do layout local validado", () => {
  const result = validateNfeEmissionPayload(minimalNfePayload({ tpImp: 3 }));

  assert.equal(result.ok, false);
  assert.equal(
    result.issues.some((issue) => issue.code === "unsupported_nfe_danfe_print_type"),
    true
  );
});

test("NF-e bloqueia payload de outro modelo no endpoint /nfe", () => {
  const result = validateNfeEmissionPayload(minimalNfePayload({ mod: 65 }));

  assert.equal(result.ok, false);
  assert.equal(result.issues.some((issue) => issue.code === "invalid_model"), true);
});

test("NF-e exige documento referenciado quando a finalidade nao e normal", () => {
  const result = validateNfeEmissionPayload(minimalNfePayload({ finNFe: 4 }));

  assert.equal(result.ok, false);
  assert.equal(result.issues.some((issue) => issue.code === "missing_document_reference"), true);
});

test("NF-e aceita documento referenciado por chave fiscal valida", () => {
  const result = validateNfeEmissionPayload(
    minimalNfePayload({
      finNFe: 4,
      NFref: [{ refNFe: "41260612345678000195550010000001231000001234" }]
    })
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
});

test("NF-e bloqueia CFOP fora do MVP de venda e devolucao", () => {
  const sale = validateNfeEmissionPayload(nfePayloadWithItem({ finNFe: 1 }, "5656"));
  const returnNfe = validateNfeEmissionPayload(
    nfePayloadWithItem(
      {
        finNFe: 4,
        NFref: [{ refNFe: "41260612345678000195550010000001231000001234" }]
      },
      "6202"
    )
  );

  assert.equal(sale.ok, false);
  assert.equal(sale.issues.some((issue) => issue.code === "unsupported_mvp_nfe_cfop"), true);
  assert.equal(returnNfe.ok, true);
  assert.deepEqual(returnNfe.issues, []);
});

test("NF-e aceita devolucao de lubrificante com CFOP 5661/6661", () => {
  for (const cfop of ["5661", "6661"]) {
    const result = validateNfeEmissionPayload(
      nfePayloadWithItem(
        {
          finNFe: 4,
          NFref: [{ refNFe: "41260612345678000195550010000001231000001234" }]
        },
        cfop
      )
    );

    assert.equal(result.ok, true, `CFOP ${cfop} deve ser aceito`);
    assert.deepEqual(result.issues, []);
  }
});

test("NF-e aceita remessa em garantia como operacao normal sem RTC", () => {
  for (const cfop of ["5915", "5949", "6915", "6949"]) {
    const result = validateNfeEmissionPayload(
      nfePayloadWithItem({ finNFe: 1 }, cfop)
    );

    assert.equal(result.ok, true);
    assert.deepEqual(result.issues, []);
  }
});

test("NF-e aceita retorno de conserto com referencia e destino correspondente", () => {
  for (const [cfop, idDest] of [["5916", 1], ["6916", 2]] as const) {
    const ide = {
      finNFe: 1, tpNF: 1, idDest,
      NFref: [{ refNFe: "41260612345678000195550010000001231000001234" }]
    };
    const validate = (changes: Record<string, unknown>) =>
      validateNfeEmissionPayload(nfePayloadWithItem({ ...ide, ...changes }, cfop));

    assert.deepEqual(validate({}).issues, []);
    assert.equal(validate({ NFref: [] }).issues[0]?.code, "missing_document_reference");
    assert.equal(validate({ NFref: [{ refNFe: "123" }] }).issues[0]?.code, "invalid_document_reference_key");
    assert.equal(validate({ idDest: 3 - idDest }).issues[0]?.code, "invalid_repair_return_destination");
    assert.equal(validate({ tpNF: 0 }).issues[0]?.code, "invalid_repair_return_destination");
    assert.equal(validate({ finNFe: 4 }).issues[0]?.code, "unsupported_mvp_nfe_cfop");
  }
});

test("NF-e bloqueia complemento e ajuste no MVP mesmo com NFref valido", () => {
  for (const finality of [2, 3, 5, 6]) {
    const result = validateNfeEmissionPayload(
      minimalNfePayload({
        finNFe: finality,
        NFref: [{ refNFe: "41260612345678000195550010000001231000001234" }]
      })
    );

    assert.equal(result.ok, false);
    assert.equal(
      result.issues.some((issue) => issue.code === "unsupported_mvp_nfe_finality"),
      true
    );
  }
});

test("NF-e preserva contrato RTC de modelo 55 para grupos IBSCBS", () => {
  const result = validateNfeEmissionPayload({
    ambiente: "homologacao",
    infNFe: {
      ide: {
        mod: 65,
        tpImp: 1
      },
      det: [
        {
          imposto: {
            IBSCBS: {
              CST: "000",
              cClassTrib: "000001",
              gIBSCBS: {
                vBC: 0
              }
            }
          }
        }
      ]
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.issues.some((issue) => issue.code === "rtc_model_mismatch"), true);
});

test("NF-e sem ide continua compativel quando nao ha grupo RTC para validar", () => {
  const result = validateNfeEmissionPayload({
    ambiente: "homologacao",
    emitente: {
      cnpj: "12345678000195"
    }
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
});
test("NF-e aceita CFOP 5411 so com opt-in manual correspondente", () => {
  const input = {
    ambiente: "homologacao",
    metadados: {
      devolucao: {
        manualCfopOverrideV1: true,
        itens: [{ nItem: 1, cProd: "P1", cfopManual: true, cfopDestino: "5411" }]
      }
    },
    infNFe: {
      ide: {
        mod: 55,
        tpImp: 1,
        finNFe: 4,
        NFref: [{ refNFe: "41260612345678000195550010000001231000001234" }]
      },
      det: [{ nItem: 1, prod: { cProd: "P1", CFOP: "5411" } }]
    }
  };

  assert.equal(validateNfeEmissionPayload(input).ok, true);

  const legacyPayload = structuredClone(input);
  legacyPayload.metadados.devolucao.manualCfopOverrideV1 = false;
  const legacyResult = validateNfeEmissionPayload(legacyPayload);
  assert.equal(legacyResult.ok, false);
  assert.equal(legacyResult.issues.some((issue) => issue.code === "unsupported_mvp_nfe_cfop"), true);

  const mismatchedPayload = structuredClone(input);
  mismatchedPayload.metadados.devolucao.itens[0].cfopDestino = "5202";
  const mismatchedResult = validateNfeEmissionPayload(mismatchedPayload);
  assert.equal(mismatchedResult.ok, false);
  assert.equal(mismatchedResult.issues.some((issue) => issue.code === "unsupported_mvp_nfe_cfop"), true);
});
