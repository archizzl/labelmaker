import { PAY_PREFERENCES, type PayPreference } from "@/lib/paypal-export";
import { Field } from "./ui";

/** How someone would rather be paid, when they have more than one way. Venmo until they choose. */
export function PreferredPayField({ value }: { value?: PayPreference | null }) {
  return (
    <Field label="Preferred payout method">
      {/* The key: a saved choice becomes the menu's default (React only sets a select's default once), so a form reset keeps it. */}
      <select key={value ?? "venmo"} name="preferredPay" defaultValue={value ?? "venmo"}>
        {PAY_PREFERENCES.map((p) => (
          <option key={p.key} value={p.key}>
            {p.label}
          </option>
        ))}
      </select>
    </Field>
  );
}
