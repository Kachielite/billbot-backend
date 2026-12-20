export interface ICurrency {
  id: number;
  code: string;
  symbol: string;
  /** How many digits people use after the point: 2, or 0 where small change isn't used. */
  decimals: number;
}

export const DEFAULT_CURRENCY = 'USD';

/**
 * Every currency in use, as CODE or CODE:symbol. The position is the id saved in the apps, so only
 * ever add to the end. Symbols must be unique, because the apps tell currencies apart by them.
 */
const LIST = `NGN:₦ KES:KSh GHS:GH₵ ZAR:R USD:$ EUR:€ GBP:£
  AED AFN ALL AMD AOA ARS AUD:A$ AWG AZN BAM BBD BDT:৳ BHD BIF BMD BND BOB BRL:R$ BSD BTN BWP BYN BZD
  CAD:CA$ CDF CHF CLP CNY:CN¥ COP CRC:₡ CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB FJD FKP GEL:₾ GIP GMD
  GNF GTQ GYD HKD:HK$ HNL HTG HUF IDR ILS:₪ INR:₹ IQD IRR ISK JMD JOD JPY:¥ KGS KHR:៛ KMF KPW KRW:₩
  KWD KYD KZT:₸ LAK:₭ LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT:₮ MOP MRU MUR MVR MWK MXN:MX$ MYR
  MZN NAD NIO NOK NPR NZD:NZ$ OMR PAB PEN PGK PHP:₱ PKR PLN PYG:₲ QAR RON RSD RUB:₽ RWF SAR SBD SCR
  SDG SEK SGD:S$ SHP SLE SOS SRD SSP STN SVC SYP SZL THB:฿ TJS TMT TND TOP TRY:₺ TTD TWD:NT$ TZS
  UAH:₴ UGX:USh UYU UZS VES VND:₫ VUV WST XAF:FCFA XCD:EC$ XCG XOF:CFA XPF:CFPF YER ZMW ZWG`;

/** Where nobody pays with small change, even if the currency has it on paper. */
const WHOLE = new Set(
  `NGN KES UGX TZS RWF BIF SOS SSP MWK GNF CDF MGA KMF DJF XAF XOF XPF JPY KRW KPW VND IDR LAK KHR
  MMK MNT UZS CLP COP PYG ARS CRC HUF ISK IQD IRR LBP SYP YER AFN PKR LKR AMD ALL RSD VUV`.split(
    /\s+/,
  ),
);

const CURRENCIES: ICurrency[] = LIST.split(/\s+/).map((item, i) => {
  const [code, symbol = code] = item.split(':');
  return { id: i + 1, code, symbol, decimals: WHOLE.has(code) ? 0 : 2 };
});

const CURRENCY_BY_CODE = new Map(CURRENCIES.map((c) => [c.code, c]));

export function getAllCurrencies(): ICurrency[] {
  return CURRENCIES;
}

export function isCurrency(code: string): boolean {
  return CURRENCY_BY_CODE.has(code);
}

/** The given code if it is real, or dollars. */
export function knownCurrency(code: string | null | undefined): string {
  const upper = code?.toUpperCase() ?? '';
  return isCurrency(upper) ? upper : DEFAULT_CURRENCY;
}

export function getCurrency(code: string): ICurrency {
  return CURRENCY_BY_CODE.get(code) ?? { id: 0, code, symbol: code, decimals: 2 };
}

export function getCurrencyById(id: number): ICurrency | undefined {
  return CURRENCIES[id - 1];
}

export function getCurrencySymbol(code: string): string {
  return getCurrency(code).symbol;
}

/** Money the way people write it, for messages: commas, and cents only when there are some. */
export function formatMoney(code: string, amount: number | string): string {
  const { symbol, decimals } = getCurrency(code);
  const value = Number(Number(amount).toFixed(decimals));
  const digits = Number.isInteger(value) ? 0 : decimals;
  const gap = /^[A-Z]{3,}$/.test(symbol) ? '\u00a0' : '';
  const text = value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return symbol + gap + text;
}
