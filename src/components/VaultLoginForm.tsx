import { useEffect, useId, useRef, useState } from "react";
import {
  newOriginNeedsPassword,
  sameOrigin,
  validOrigin,
  VAULT_LIMITS,
  type AddVaultLogin,
  type UpdateVaultLogin,
  type VaultItemScope,
  type VaultLogin,
} from "../shared/vault";
import { FormMessage } from "./ui/form-message";

export function VaultLoginForm({
  editing,
  disabled,
  busy,
  isPersonal,
  canManageHousehold,
  onError,
  onSubmitAdd,
  onSubmitEdit,
  onCancel,
}: {
  editing?: VaultLogin | undefined;
  disabled: boolean;
  busy: boolean;
  isPersonal: boolean;
  canManageHousehold: boolean;
  onError: (message: string) => void;
  onSubmitAdd: (input: AddVaultLogin) => void;
  onSubmitEdit: (itemId: string, body: UpdateVaultLogin) => void;
  onCancel: () => void;
}) {
  const labelInput = useRef<HTMLInputElement>(null);
  const originErrorId = useId();
  const movedId = useId();
  useEffect(() => {
    labelInput.current?.focus();
  }, []);
  const [form, setForm] = useState<Omit<AddVaultLogin, "password" | "otpSecret">>(() =>
    editing
      ? {
          label: editing.label,
          origin: editing.origin,
          identifier: editing.identifier,
          identifierType: editing.identifierType,
        }
      : { label: "", origin: "", identifier: "", identifierType: "email" },
  );
  const [password, setPassword] = useState("");
  const [otpSecret, setOtpSecret] = useState("");
  const [clearOtp, setClearOtp] = useState(false);
  const [loginScope, setLoginScope] = useState<VaultItemScope>("bot");

  const clearSecrets = () => {
    setPassword("");
    setOtpSecret("");
  };

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden") clearSecrets();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", clearSecrets);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", clearSecrets);
    };
  }, []);

  const trimmedOrigin = form.origin.trim();
  const originInvalid = trimmedOrigin.length > 0 && !validOrigin(trimmedOrigin);
  // The server refuses this edit without a password; asking here saves the round trip.
  const moved =
    !!editing && validOrigin(trimmedOrigin) && !sameOrigin(trimmedOrigin, editing.origin);
  const passwordRequired = !editing || moved;
  const removeOtp = clearOtp && !moved;

  return (
    <form
      className="vault-form grid gap-4 border-t border-line pt-4 [&_label]:m-0 [&_label]:text-sm [&>p.muted]:m-0 [&>p.muted]:text-sm [&>p.muted]:leading-[1.6]"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        const normalizedOrigin = form.origin.trim();
        if (!validOrigin(normalizedOrigin)) {
          onError("Enter the website address through the hostname, such as https://example.com.");
          return;
        }
        const trimmedOtp = otpSecret.trim();
        const enteredPassword = password;
        clearSecrets();
        if (editing) {
          const body: UpdateVaultLogin = {
            label: form.label.trim(),
            origin: normalizedOrigin,
            identifierType: form.identifierType,
            identifier: form.identifier.trim(),
            ...(enteredPassword ? { password: enteredPassword } : {}),
            ...(removeOtp ? { otpSecret: "" } : trimmedOtp ? { otpSecret: trimmedOtp } : {}),
            ...(editing.scope && editing.scope !== "bot" ? { scope: editing.scope } : {}),
          };
          onSubmitEdit(editing.id, body);
        } else {
          const input: AddVaultLogin = {
            label: form.label.trim(),
            origin: normalizedOrigin,
            identifierType: form.identifierType,
            identifier: form.identifier.trim(),
            password: enteredPassword,
            ...(trimmedOtp ? { otpSecret: trimmedOtp } : {}),
            ...(loginScope !== "bot" ? { scope: loginScope } : {}),
          };
          onSubmitAdd(input);
        }
      }}
    >
      {editing && <h3>Edit {editing.label}</h3>}
      <label>
        Label
        <input
          ref={labelInput}
          required
          maxLength={VAULT_LIMITS.label}
          value={form.label}
          disabled={disabled}
          onChange={(event) => setForm({ ...form, label: event.target.value })}
          placeholder={editing ? undefined : "Ranch supply account"}
        />
      </label>
      <label>
        Website address
        <input
          required
          type="url"
          maxLength={VAULT_LIMITS.origin}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={originInvalid || undefined}
          aria-describedby={originInvalid ? originErrorId : undefined}
          value={form.origin}
          disabled={disabled}
          onChange={(event) => setForm({ ...form, origin: event.target.value })}
          placeholder={editing ? undefined : "https://example.com"}
        />
      </label>
      {originInvalid && (
        <FormMessage id={originErrorId} tone="error">
          Enter the website address through the hostname, such as https://example.com.
        </FormMessage>
      )}
      {!editing && (
        <p className="muted">
          Use the exact website, such as https://example.com, without a page path. WildBots checks
          the website before filling credentials.
        </p>
      )}
      <label>
        Identifier type
        <select
          value={form.identifierType}
          disabled={disabled}
          onChange={(event) =>
            setForm({
              ...form,
              identifierType: event.target.value as AddVaultLogin["identifierType"],
            })
          }
        >
          <option value="email">Email</option>
          <option value="username">Username</option>
          <option value="phone">Phone</option>
        </select>
      </label>
      <label>
        {form.identifierType === "email"
          ? "Email"
          : form.identifierType === "phone"
            ? "Phone"
            : "Username"}
        <input
          required
          maxLength={VAULT_LIMITS.identifier}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          value={form.identifier}
          disabled={disabled}
          onChange={(event) => setForm({ ...form, identifier: event.target.value })}
        />
      </label>
      <label>
        {moved
          ? "Password for the new website"
          : editing
            ? "New password (leave blank to keep current)"
            : "Password"}
        <input
          required={passwordRequired}
          aria-describedby={moved ? movedId : undefined}
          type="password"
          maxLength={VAULT_LIMITS.password}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          value={password}
          disabled={disabled}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      {moved && (
        <FormMessage id={movedId} tone="notice">
          {newOriginNeedsPassword}
        </FormMessage>
      )}
      <label>
        {editing ? "New authenticator secret (optional)" : "Authenticator secret (optional)"}
        <input
          type="password"
          maxLength={VAULT_LIMITS.otpSecret}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          value={otpSecret}
          disabled={disabled || removeOtp}
          onChange={(event) => setOtpSecret(event.target.value)}
          placeholder={passwordRequired ? "Base32 TOTP setup key" : "Leave blank to keep current"}
        />
      </label>
      {editing?.hasOtp && !moved && (
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={clearOtp}
            disabled={disabled}
            onChange={(event) => {
              setClearOtp(event.target.checked);
              if (event.target.checked) setOtpSecret("");
            }}
          />{" "}
          Remove saved authenticator secret
        </label>
      )}
      {!editing && (
        <label>
          Scope
          <select
            value={loginScope}
            disabled={disabled}
            onChange={(event) => setLoginScope(event.target.value as VaultItemScope)}
          >
            <option value="bot">This assistant only</option>
            {isPersonal && <option value="owner">My personal assistants</option>}
            {canManageHousehold && <option value="household">Household (all assistants)</option>}
          </select>
        </label>
      )}
      <div className="actions">
        <button
          className="primary"
          disabled={
            disabled ||
            !form.label.trim() ||
            !form.identifier.trim() ||
            (passwordRequired && !password) ||
            !validOrigin(form.origin)
          }
        >
          {busy ? "Saving..." : editing ? "Update login" : "Save login"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            clearSecrets();
            onCancel();
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
