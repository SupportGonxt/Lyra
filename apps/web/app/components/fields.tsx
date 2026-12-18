import {
  Badge,
  Checkbox,
  DateTime,
  Field,
  formatMoney,
  Input,
  MoneyField,
  useUiCurrency,
  isOpaqueRef,
  Money,
  Select,
  Textarea,
  type BadgeTone
} from "@lyra/ui";
import { RULE_REASONS, RULE_WHAT, ruleRows } from "../modules/audience-rule";
import type { ColumnSpec, FieldSpec, Row } from "../modules/spec";
import { who, type Names } from "../names";
import { FIELD_LOCALES, formKind, humanise, inputValue, localizedValue, optionLabel, optionWords } from "../modules/spec";
import { RefPicker, type RefOption } from "./ref-picker";

// One place that knows how a typed value renders and how it is edited. Both
// route files (module.tsx, record.tsx) and every bespoke screen share it, so a
// money column looks the same in a case list and on a settlement page.

/** Status words the platform reuses everywhere, mapped to the six tones. */
const TONES: Record<string, BadgeTone> = {
  active: "success",
  approved: "success",
  matched: "success",
  verified: "success",
  settled: "success",
  issued: "success",
  done: "success",
  closed: "neutral",
  posted: "success",
  paid: "success",
  live: "success",
  running: "info",
  reconciling: "info",
  assessing: "info",
  quoting: "info",
  review: "info",
  in_progress: "info",
  extracting: "info",
  intake: "neutral",
  draft: "neutral",
  open: "neutral",
  pending: "warning",
  approval: "warning",
  awaiting_docs: "warning",
  blocked: "warning",
  variance: "warning",
  high: "warning",
  urgent: "danger",
  failed: "danger",
  rejected: "danger",
  cancelled: "danger",
  withdrawn: "danger",
  lapsed: "danger",
  breached: "danger",
  error: "danger"
};

export function toneFor(value: string): BadgeTone {
  return TONES[value] ?? "neutral";
}

export interface CellProps {
  column: ColumnSpec;
  row: Row;
  locale: string;
  /** Resolves a value to its translated label (`status.issued`), if the pack has one. */
  label: (key: string) => string;
  /** Ref → name, from the loader's /v1/names batch. Absent = show the short ref. */
  resolved?: Names;
}

export function Cell({ column, row, locale, label, resolved = {} }: CellProps) {
  // Unconditional hook call, the same discipline FieldInput below documents:
  // a money cell whose row carries no currency column still needs the
  // tenant's functional currency.
  const inherited = useUiCurrency();
  const value = row[column.name];
  if (value === null || value === undefined || value === "") {
    return <span className="text-subtle">—</span>;
  }

  switch (column.type) {
    case "money": {
      // The row's own currency if it states one, else the tenant's — the rule
      // the form side has always applied (moneyCurrency). A column that names
      // currencyFrom keeps its per-row currency: a book of many currencies is
      // not the tenant's currency.
      const currency = (column.currencyFrom ? String(row[column.currencyFrom] ?? "") : "") || inherited;
      // A number with no currency beside it is not money (docs/22 §5.1).
      if (!currency) return <span className="tabular-nums">{String(value)}</span>;
      return <Money amountMinor={Number(value)} currency={currency} locale={locale} />;
    }
    case "date":
    case "datetime":
      return (
        <DateTime
          value={Number(value)}
          locale={locale}
          precision={column.type === "date" ? "day" : "minute"}
        />
      );
    case "boolean":
      return <span>{label(value ? "yes" : "no")}</span>;
    case "json": {
      // The customers list headed a column NAME and printed
      // `{"en":"E2E Visitor"}`, and TAGS `["portal-lead"]`. A JSON column holds
      // a localised name, a list or a small map — all three are readable.
      const text = readable(value, locale);
      if (!text) return <span className="text-subtle">—</span>;
      return <span>{truncate(text, 60)}</span>;
    }
    case "measure": {
      const unit = column.unitFrom ? String(row[column.unitFrom] ?? "") : "";
      const currency = column.currencyFrom ? String(row[column.currencyFrom] ?? "") : "";
      return (
        <span className="tabular-nums">{measure(Number(value), unit, currency, locale)}</span>
      );
    }
    case "number":
      return <span className="tabular-nums">{String(value)}</span>;
    case "rate":
      // Parts per million on the wire, a percentage on screen: 400000 is 40%,
      // and printed bare beside money columns it read as an amount.
      return <span className="tabular-nums">{formatRate(Number(value), locale)}</span>;
    case "ratio":
      return (
        <span className="tabular-nums">
          {new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(Number(value) / 1_000_000)}
        </span>
      );
    default: {
      const text = String(value);
      if (column.badge) {
        return (
          <Badge tone={toneFor(text)} size="sm" dot>
            {optionLabel(label, column.name, text)}
          </Badge>
        );
      }
      // An enum the pack has words for reads as those words: the channels list
      // printed `b2c`, `call_centre` and `us` where the same pack already had
      // "Direct", "Call centre" and "We collect" — badges were the only cells
      // consulting it. No label means the value is not an enum (a key, a
      // number, an email), so it stays exactly as it is.
      const labelled = optionWords(label, column.name, text);
      if (labelled) return <span>{labelled}</span>;
      // A ref-shaped value is an id that escaped into the interface: the cases
      // list printed `user:us_01KE…FMN` under OWNER. `who` names it when the
      // batch resolved it and shortens it when it did not. Only ref-shaped
      // values go through it: `who`'s other half says a `scope:key` as words
      // ("New commission rates"), which is right for an approval's subject and
      // wrong for a conversation's external reference — it turned the customer's
      // own WhatsApp number `wa:971559876543` into "Wa 971559876543".
      const named = isOpaqueRef(text) ? who(text, resolved) : null;
      return <span>{truncate(named ?? text, 80)}</span>;
    }
  }
}

/**
 * The input for one spec field, pre-filled from `row` when editing.
 *
 * `invalid` answers "did the API reject this input, and what should it say" for
 * one field name. A function rather than the `problem.errors` map itself for two
 * reasons: the map's values are zod's own English and unshowable (CLAUDE.md §7),
 * so the wording has to come from the caller's labeller; and this file is
 * deliberately translator-free — every string reaches it through `label`.
 * `field.name` is the same string the form posts and the same key
 * `apps/api/src/http.ts:33` builds, which is what makes the lookup direct.
 */
/**
 * The currency a money field is edited **in**: the row's own if it states one, else the
 * tenant's.
 *
 * `inherited` is passed in rather than read here: `useUiCurrency` is a hook, and a hook
 * called from a plain function that JSX invokes conditionally is a hook-order bug that
 * only shows up on the screen where the condition flips.
 */
function moneyCurrency(field: FieldSpec, row: Row | undefined, inherited: string): string {
  const from = field.currencyFrom ? row?.[field.currencyFrom] : undefined;
  return typeof from === "string" && from ? from : inherited;
}

/** A row's current minor amount, if the row has one — the start value a `MoneyField` shows. */
function defaultMinorOf(row: Row | undefined, name: string): number | undefined {
  const raw = row?.[name];
  return typeof raw === "number" && Number.isSafeInteger(raw) ? raw : undefined;
}

export function FieldInput({
  field,
  row,
  label,
  disabled,
  invalid,
  options
}: {
  field: FieldSpec;
  row?: Row;
  label: (key: string) => string;
  disabled?: boolean;
  invalid?: (name: string) => string | undefined;
  /** Choices for id-shaped fields (REF_SOURCES), keyed by field name. */
  options?: Readonly<Record<string, readonly RefOption[]>>;
}) {
  const error = invalid?.(field.name);
  const kind = formKind(field);
  const hint = hintFor(field, label);
  const value = inputValue(field, row);
  // Read once, unconditionally, at the top of the component — see `moneyCurrency`.
  const inheritedCurrency = useUiCurrency();
  // Spread conditionally: exactOptionalPropertyTypes rejects an explicit
  // `undefined` where the prop is optional.
  const common = {
    name: field.name,
    ...(field.required ? { required: true } : {}),
    ...(disabled ? { disabled: true } : {})
  };

  if (field.type === "boolean") {
    // Checkbox carries its own label, so it does not sit inside a Field — and
    // so it has no error slot. ponytail: a boolean coerces rather than failing
    // validation, so nothing has been seen to land here; give Checkbox an
    // `error` prop if one ever does.
    return (
      <Checkbox
        name={field.name}
        label={label(field.name)}
        defaultChecked={Boolean(row?.[field.name])}
        {...(disabled ? { disabled: true } : {})}
      />
    );
  }

  return (
    <Field
      label={label(field.name)}
      // The rule builder's rows are each optional; an empty rule is the API's
      // to refuse (audienceRuleProblem), and a required Field would mark every
      // blank row required and block the submit.
      required={kind === "rule" ? false : (field.required ?? false)}
      {...(hint ? { hint } : {})}
      {...(error ? { error } : {})}
    >
      {kind === "localized" ? (
        // One box per language, each set in its own direction, instead of a
        // JSON object typed by hand.
        <div className="grid gap-2 sm:grid-cols-2">
          {FIELD_LOCALES.map((locale) => (
            <Input
              key={locale}
              name={`${field.name}.${locale}`}
              lang={locale}
              dir={locale === "ar" ? "rtl" : "ltr"}
              prefix={locale.toUpperCase()}
              aria-label={`${label(field.name)} — ${label(`lang.${locale}`)}`}
              defaultValue={localizedValue(row, field.name, locale)}
              {...(field.required && locale === "en" ? { required: true } : {})}
              {...(disabled ? { disabled: true } : {})}
            />
          ))}
        </div>
      ) : kind === "ref" ? (
        <RefPicker
          name={field.name}
          options={options?.[field.name] ?? []}
          defaultValue={value}
          placeholder={label("field.pick")}
          {...(field.required ? { required: true } : {})}
        />
      ) : kind === "rule" ? (
        <RuleBuilder name={field.name} stored={row?.[field.name]} fallback={value} label={label} disabled={disabled ?? false} />
      ) : kind === "list" ? (
        <Input {...common} defaultValue={value} />
      ) : field.type === "select" ? (
        <Select
          name={field.name}
          {...(value ? { defaultValue: value } : {})}
          options={(field.options ?? []).map((option) => ({
            value: option,
            label: optionLabel(label, field.name, option)
          }))}
          {...(disabled ? { disabled } : {})}
        />
      ) : field.type === "json" || field.type === "textarea" ? (
        <Textarea
          {...common}
          rows={field.type === "json" ? 6 : 3}
          defaultValue={value}
          className={field.type === "json" ? "font-mono text-12" : undefined}
        />
      ) : field.type === "money" ? (
        // The conversion seam, and the reason this branch exists at all: the field
        // submits **minor units** and the label a reader sees names no unit, so
        // "Subtotal" accepted 1575 and stored 1575 fils — rendered as AED 15.75. The
        // 2026-10-01 sweep's WEB finding.
        //
        // `currency` is the row's own when it declares one (`field.currencyFrom`),
        // otherwise the tenant's functional currency from the provider. There is no
        // third case and no guessing: a create form has no row, and the tenant's
        // currency is resolved from `me.policy.currency` in `session.server.ts`.
        <MoneyField
          name={field.name}
          currency={moneyCurrency(field, row, inheritedCurrency)}
          {...(field.required ? { required: true } : {})}
          {...(disabled ? { disabled: true } : {})}
          {...(defaultMinorOf(row, field.name) !== undefined
            ? { defaultMinor: defaultMinorOf(row, field.name) as number }
            : {})}
        />
      ) : (
        <Input
          {...common}
          type={inputTypeFor(field)}
          defaultValue={value}
            {...stepFor(field.type)}
        />
      )}
    </Field>
  );
}

/**
 * One `value` column, four meanings. NORTH stores every metric as an integer —
 * minor units for money, basis points for a share, milliseconds for a duration
 * — so the snapshots list printed premium in cents (`74300000`) and a 88.1%
 * response rate (`8810`) in the same column with no unit anywhere on screen.
 */
export function measure(value: number, unit: string, currency: string, locale: string): string {
  if (!Number.isFinite(value)) return "—";
  switch (unit) {
    case "money":
      return currency ? formatMoney(value, currency, locale) : String(value);
    case "percent":
    case "ratio":
      // Basis points (north.ts `thresholdValue.hint`), which is ppm × 100.
      return formatRate(value * 100, locale);
    case "duration_ms":
      return value >= 1000
        ? new Intl.NumberFormat(locale, {
            style: "unit",
            unit: "second",
            maximumFractionDigits: 2
          }).format(value / 1000)
        : new Intl.NumberFormat(locale, { style: "unit", unit: "millisecond" }).format(value);
    default:
      return new Intl.NumberFormat(locale).format(value);
  }
}

/** Numeric inputs need a step or the browser rejects a decimal share. */
/**
 * Three of the field types are entered in units nothing on the screen states.
 * `json` wants a literal JSON document rather than prose; `rate` is stored as
 * parts per million and typed as a percentage; `ratio` is stored the same way
 * and typed as the plain multiplier (`inputValue` divides by 10,000 and
 * 1,000,000 respectively). 434 spec fields across the workspaces carry 13
 * hints between them, so per-field prose was never going to cover this — the
 * *type* is what needs explaining, and it explains identically everywhere.
 *
 * `money` **is** here now, and the reason it was not is the defect. This read:
 * *"`money` is deliberately not here: it submits raw and every money field is named
 * `..Minor`, which says it on the label itself."* — conflating the **field name** with
 * the **label**. The reader sees "Premium", not "premiumMinor"; the guard that should
 * have caught this passed only because its fixture supplied an *empty* label table, so
 * the label fell back to the field name, which is the one string containing "Minor".
 *
 * Verified end to end: a `<label>Subtotal</label>` over
 * `<input type="number" step="1" name="subtotalMinor">`, `1575` posted raw, and the
 * list beside it rendered **AED 15.75**.
 */
function hintFor(field: FieldSpec, label: (key: string) => string): string | undefined {
  if (field.hintKey) return label(field.hintKey);
  const kind = formKind(field);
  if (kind === "list") return label("field.hint.list");
  if (kind === "localized" || kind === "ref" || kind === "rule") return undefined;
  // `money` is **excluded again**, and for the opposite reason it used to be. It was
  // excluded on the false premise that "the label says it"; it is excluded now because
  // the field renders a `MoneyField`, which takes major units and shows the currency
  // beside them — so a hint reading "in minor units, 1575 is 15.75" would be a
  // **second, wrong** statement about the same input. The defect was never that money
  // lacked a hint; it was that money lacked a conversion.
  if (field.type === "json" || field.type === "rate" || field.type === "ratio") {
    return label(`field.hint.${field.type}`);
  }
  return undefined;
}

function stepFor(type: FieldSpec["type"]): { step?: number } {
  switch (type) {
    case "money":
    case "number":
      return { step: 1 };
    case "rate":
      return { step: 0.01 };
    case "ratio":
      return { step: 0.000001 };
    default:
      return {};
  }
}

/** Parts per million as a percentage, trailing zeroes dropped. */
export function formatRate(ppm: number, locale: string): string {
  if (!Number.isFinite(ppm)) return "—";
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 4
  }).format(ppm / 1_000_000);
}

function inputTypeFor(field: FieldSpec): string {
  switch (field.type) {
    case "number":
    case "money":
    case "rate":
    case "ratio":
      return "number";
    case "date":
      return "date";
    case "datetime":
      return "datetime-local";
    default:
      return "text";
  }
}

/**
 * A JSON value as a person reads it: `{en,ar}` in their own locale, a list as
 * a comma-separated list, anything else as its labelled pairs. Empty comes
 * back empty so the caller can render the same em dash a null does.
 */
export function readable(value: unknown, locale: string): string {
  const raw =
    typeof value === "string" && /^\s*[[{]/.test(value) ? safeParse(value) : value;
  if (raw === null || raw === undefined) return "";
  if (Array.isArray(raw)) {
    return raw
      .map((one) => readable(one, locale))
      .filter(Boolean)
      .join(", ");
  }
  if (typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const localised = record[locale] ?? record.en;
    if (typeof localised === "string") return localised.trim();
    return Object.entries(record)
      .map(([key, one]) => {
        // A flag map (`{"pep":true,"sanctions":false}`) reads as the flags that
        // are set, not as a list of the word "true".
        if (typeof one === "boolean") return one ? humanise(key) : "";
        const text = readable(one, locale);
        return text ? `${humanise(key)}: ${text}` : "";
      })
      .filter(Boolean)
      .join(", ");
  }
  return String(raw).trim();
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * docs/30 SIGNAL gap 3: an audience rule as rows (modules/audience-rule.ts).
 * No client script — each row is a what/value pair the action assembles; a
 * stored rule the rows cannot show stays in its JSON box, untouched.
 */
function RuleBuilder({
  name,
  stored,
  fallback,
  label,
  disabled
}: {
  name: string;
  stored: unknown;
  fallback: string;
  label: (key: string) => string;
  disabled: boolean;
}) {
  const view = ruleRows(stored);
  const off = disabled ? { disabled: true } : {};
  if (!view) {
    return <Textarea name={name} rows={6} defaultValue={fallback} className="font-mono text-12" {...off} />;
  }
  const reasons = `${name}-reasons`;
  return (
    <div className="flex flex-col gap-2">
      <Select
        name={`${name}.join`}
        aria-label={label("rule.join")}
        defaultValue={view.join}
        options={[
          { value: "all", label: label("rule.join.all") },
          { value: "any", label: label("rule.join.any") }
        ]}
        {...off}
      />
      <datalist id={reasons}>
        {RULE_REASONS.map((reason) => (
          <option key={reason} value={reason}>
            {label(reason)}
          </option>
        ))}
      </datalist>
      {view.rows.map((row, i) => (
        <div key={i} className="grid gap-2 sm:grid-cols-2">
          <Select
            name={`${name}.${i}.what`}
            aria-label={`${label("rule.what")} ${i + 1}`}
            defaultValue={row.what}
            options={[
              { value: "", label: label("rule.what.none") },
              ...RULE_WHAT.map((what) => ({ value: what, label: label(`rule.what.${what}`) }))
            ]}
            {...off}
          />
          <Input
            name={`${name}.${i}.value`}
            aria-label={`${label("rule.value")} ${i + 1}`}
            defaultValue={row.value}
            list={reasons}
            {...off}
          />
        </div>
      ))}
    </div>
  );
}
