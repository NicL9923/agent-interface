import type { Bootstrap, Bot } from "../../shared/types";
import type { BotForm } from "../harness";
import { VaultPanel } from "../../components/VaultPanel";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";

export function AccessSection({
  existing,
  form,
  setForm,
  busy,
  advanced,
  bootstrap,
  mcpServers,
}: {
  existing: Bot;
  form: BotForm;
  setForm: (form: BotForm) => void;
  busy: boolean;
  advanced: boolean;
  bootstrap: Bootstrap;
  mcpServers: string[];
}) {
  return (
    <>
      <section className="settings-section">
        <VaultPanel
          key={existing.id}
          botId={existing.id}
          name={existing.name}
          isPersonal={existing.shared === false}
        />
      </section>
      {(advanced || mcpServers.length > 0) && (
        <section
          className="settings-section mcp-servers"
          role="group"
          aria-labelledby="settings-mcp-heading"
        >
          <h2 id="settings-mcp-heading">MCP servers</h2>
          <p className="muted">
            Turn on the MCP servers this assistant may use. Save changes to apply them.
          </p>
          {mcpServers.length ? (
            <div className="capability-list">
              {mcpServers.map((name) => {
                const unconfigured =
                  existing.availableMcpServers !== undefined &&
                  !existing.availableMcpServers.includes(name);
                const checked = form.enabledMcpServers?.includes(name) ?? false;
                return (
                  <div className="capability-row" key={name}>
                    <label className="capability-item flex-row items-start gap-3.5 border-b border-line py-3 [&_small]:mt-[5px] [&_small]:block [&_small]:text-xs [&_small]:leading-[1.5] [&_small]:text-muted-text [&_strong]:block">
                      <Input
                        type="checkbox"
                        checked={checked}
                        disabled={busy || !bootstrap.capabilities.botConfiguration.supported}
                        onChange={(event) =>
                          setForm({
                            ...form,
                            enabledMcpServers: event.target.checked
                              ? [...(form.enabledMcpServers ?? []), name]
                              : (form.enabledMcpServers ?? []).filter((id) => id !== name),
                          })
                        }
                      />
                      <span>
                        <strong>{name}</strong>
                        {unconfigured && (
                          <>
                            <span className="mcp-unconfigured-badge">Not configured</span>
                            <small>Saved, but no longer reported by this server</small>
                          </>
                        )}
                      </span>
                    </label>
                    {unconfigured && checked && (
                      <Button
                        type="button"
                        className="ghost compact"
                        disabled={busy || !bootstrap.capabilities.botConfiguration.supported}
                        onClick={() =>
                          setForm({
                            ...form,
                            enabledMcpServers: (form.enabledMcpServers ?? []).filter(
                              (id) => id !== name,
                            ),
                          })
                        }
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="muted">No MCP servers are configured for this assistant.</p>
          )}
        </section>
      )}
    </>
  );
}
