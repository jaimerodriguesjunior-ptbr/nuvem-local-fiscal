import { validateDocumentReferences } from "./document-reference-rules.js";
import { validateRtcPayload } from "./rtc-rules.js";
import {requestsSalesReturnEntry,validSalesReturnEntry} from './sales-return-entry-profile.js';

type JsonObject = Record<string, unknown>;

export type NfeValidationIssue = {
  code: string;
  message: string;
  path: string;
};

export type NfeValidationResult = {
  ok: boolean;
  issues: NfeValidationIssue[];
};

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

function rootInfNFe(payload: JsonObject) {
  return asObject(payload.infNFe) ?? payload;
}

function text(value: unknown) {
  return String(value ?? "").trim();
}

function documentDigits(value: unknown) {
  return String(value ?? "").replace(/\D/g, "");
}

function isValidCpf(value: string) {
  if (!/^\d{11}$/.test(value) || /^(\d)\1+$/.test(value)) return false;
  const digit = (length: number) => {
    const sum = value.slice(0, length).split("").reduce((total, item, index) => total + Number(item) * (length + 1 - index), 0);
    const result = (sum * 10) % 11;
    return result === 10 ? 0 : result;
  };
  return digit(9) === Number(value[9]) && digit(10) === Number(value[10]);
}

function isValidCnpj(value: string) {
  if (!/^\d{14}$/.test(value) || /^(\d)\1+$/.test(value)) return false;
  const digit = (base: string) => {
    let factor = base.length - 7;
    const sum = base.split("").reduce((total, item) => {
      const next = total + Number(item) * factor;
      factor = factor === 2 ? 9 : factor - 1;
      return next;
    }, 0);
    const result = 11 - (sum % 11);
    return result >= 10 ? 0 : result;
  };
  return digit(value.slice(0, 12)) === Number(value[12]) && digit(value.slice(0, 13)) === Number(value[13]);
}

const nfeMvpSaleCfops = new Set([
  "5101",
  "5102",
  "6101",
  "6102",
  "5915",
  "5949",
  "6915",
  "6949"
]);
const repairReturnDestinations = new Map([["5916", "1"], ["6916", "2"]]);
const nfeMvpReturnCfops = new Set([
  "5202",
  "6202",
  // Devolucao de compra de combustivel/lubrificante para comercializacao.
  "5661",
  "6661"
]);

function nfeMvpFinalityAllowed(value: unknown) {
  const finality = text(value || "1");
  return finality === "1" || finality === "4";
}

function nfeMvpCfopAllowed(finality: string, cfop: string, allowManual5411 = false) {
  if (finality === "1") return nfeMvpSaleCfops.has(cfop);
  if (finality === "4") return nfeMvpReturnCfops.has(cfop) || (allowManual5411 && cfop === "5411");
  return false;
}

function returnMetadata(payload: JsonObject, infNFe: JsonObject) {
  const metadata = asObject(infNFe.metadados) ?? asObject(payload.metadados) ?? asObject(infNFe.metadata) ?? asObject(payload.metadata);
  return asObject(metadata?.devolucao) ?? asObject(metadata?.return) ?? {};
}

function returnItemMetadata(metadata: JsonObject, detail: JsonObject, index: number) {
  const product = asObject(detail.prod) ?? {};
  const itemNumber = Number(detail.nItem ?? index + 1);
  const productCode = text(product.cProd ?? product.codigo);
  return asArray(metadata.itens ?? metadata.items)
    .map(asObject)
    .find((item) => {
      if (!item) return false;
      const candidateNumber = Number(item.nItem ?? item.item ?? item.indice);
      const candidateCode = text(item.cProd ?? item.codigo ?? item.productCode);
      return (Number.isFinite(candidateNumber) && candidateNumber === itemNumber) ||
        (productCode && candidateCode && candidateCode === productCode);
    }) ?? {};
}

function manualReturnItemMetadata(metadata: JsonObject, detail: JsonObject, index: number) {
  const itemNumber = Number(detail.nItem ?? index + 1);
  return asArray(metadata.itens ?? metadata.items)
    .map(asObject)
    .find((item) => item && Number(item.nItem ?? item.item ?? item.indice) === itemNumber)
    ?? returnItemMetadata(metadata, detail, index);
}

function pushIssue(
  issues: NfeValidationIssue[],
  code: string,
  path: string,
  message: string
) {
  issues.push({ code, path, message });
}

export function validateNfeEmissionPayload(payload: JsonObject): NfeValidationResult {
  const issues: NfeValidationIssue[] = [];
  const rtcValidation = validateRtcPayload(payload, { expectedModel: 55 });
  issues.push(...rtcValidation.issues);
  const referenceValidation = validateDocumentReferences(payload);
  issues.push(...referenceValidation.issues);

  const infNFe = rootInfNFe(payload);
  const ide = asObject(infNFe.ide);
  const dest = asObject(infNFe.dest) ?? asObject(infNFe.destinatario);
  if (dest) {
    const cpf = documentDigits(dest.CPF ?? dest.cpf);
    const cnpj = documentDigits(dest.CNPJ ?? dest.cnpj);
    if (cpf && cnpj) {
      pushIssue(issues, "recipient_document_conflict", "infNFe.dest", "Informe somente CPF ou CNPJ do destinatario.");
    } else if (cpf && !isValidCpf(cpf)) {
      pushIssue(issues, "invalid_recipient_cpf", "infNFe.dest.CPF", "CPF do destinatario invalido.");
    } else if (cnpj && !isValidCnpj(cnpj)) {
      pushIssue(issues, "invalid_recipient_cnpj", "infNFe.dest.CNPJ", "CNPJ do destinatario invalido.");
    } else if (cpf) {
      dest.CPF = cpf;
      delete dest.cpf;
    } else if (cnpj) {
      dest.CNPJ = cnpj;
      delete dest.cnpj;
    }
  }
  if (!ide) {
    return { ok: issues.length === 0, issues };
  }

  const model = text(ide.mod);
  if (model && model !== "55") {
    pushIssue(
      issues,
      "invalid_model",
      "infNFe.ide.mod",
      "NF-e deve usar modelo 55 no endpoint /nfe."
    );
  }

  const printType = text(ide.tpImp);
  if (printType && printType !== "1") {
    pushIssue(
      issues,
      "unsupported_nfe_danfe_print_type",
      "infNFe.ide.tpImp",
      "DANFE NF-e local esta validado apenas para tpImp=1 (A4 retrato); outros formatos exigem decisao e layout proprios."
    );
  }

  if (!nfeMvpFinalityAllowed(ide.finNFe)) {
    pushIssue(
      issues,
      "unsupported_mvp_nfe_finality",
      "infNFe.ide.finNFe",
      "MVP fiscal aceita NF-e de venda normal ou devolucao; outras finalidades exigem suporte tecnico e homologacao propria."
    );
  }

  const finality = text(ide.finNFe || "1");
  const returnMeta = returnMetadata(payload, infNFe);
  const entryRequested=requestsSalesReturnEntry(payload);
  const validEntry=entryRequested&&validSalesReturnEntry(payload);
  if(entryRequested&&!validEntry)pushIssue(issues,'unsupported_sales_return_entry_profile','infNFe',
    'Entrada por devolucao de venda fora do perfil versionado interno 1.202/CSOSN 900.');
  const details = asArray(infNFe.det);
  details.forEach((detail, index) => {
    const item = asObject(detail);
    const product = asObject(item?.prod);
    const cfop = text(product?.CFOP);
    const repairDestination = repairReturnDestinations.get(cfop);
    if (repairDestination && finality === "1") {
      if (text(ide.tpNF) !== "1" || text(ide.idDest) !== repairDestination) {
        pushIssue(issues, "invalid_repair_return_destination", `infNFe.det[${index}].prod.CFOP`,
          "Retorno de conserto exige saida interna (5916) ou interestadual (6916).");
      }
      if (!asArray(ide.NFref).some((ref) => text(asObject(ref)?.refNFe))) {
        pushIssue(issues, "missing_document_reference", "infNFe.ide.NFref",
          "Informe a chave da NF-e de remessa em refNFe para o retorno de conserto.");
      }
      return;
    }
    const itemMeta = returnMeta.manualCfopOverrideV1 === true
      ? manualReturnItemMetadata(returnMeta, item ?? {}, index)
      : returnItemMetadata(returnMeta, item ?? {}, index);
    const allowManual5411 = returnMeta.manualCfopOverrideV1 === true
      && itemMeta.cfopManual === true
      && text(itemMeta.cfopDestino) === cfop;
    if (!cfop || !nfeMvpFinalityAllowed(finality) || (validEntry&&cfop==='1202') || nfeMvpCfopAllowed(finality, cfop, allowManual5411)) {
      return;
    }

    pushIssue(
      issues,
      "unsupported_mvp_nfe_cfop",
      `infNFe.det[${index}].prod.CFOP`,
      `MVP fiscal aceita NF-e somente para venda/devolucao ja homologadas; CFOP ${cfop} exige suporte tecnico e homologacao propria.`
    );
  });

  return { ok: issues.length === 0, issues };
}

export function assertValidNfeEmissionPayload(payload: JsonObject) {
  const result = validateNfeEmissionPayload(payload);
  if (!result.ok) {
    const error = new Error(
      `Payload NF-e invalido: ${result.issues.map((issue) => issue.message).join(" ")}`
    );
    Object.assign(error, { issues: result.issues });
    throw error;
  }
}
