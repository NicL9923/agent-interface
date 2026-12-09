import { useCallback, useEffect, useState } from "react";
import { request } from "../client-api";
import { SettingsConfirmation } from "../components/SettingsConfirmation";
import { Button } from "../components/ui/button";
import type { LinkedMac } from "../shared/mac";
import { formatWhen } from "../time";

/** Where a Mac stands, in a few words. */
export function macStatus(mac: LinkedMac, now = Date.now()) {
  if (mac.online && mac.state?.paused) return "Online · assistants paused";
  if (mac.online) return mac.state?.screenLocked ? "Online · screen locked" : "Online";
  return mac.lastSeenAt
    ? `Offline · last seen ${formatWhen(mac.lastSeenAt, { now, inline: true })}`
    : "Never connected";
}

function macDetails(mac: LinkedMac): string {
  const parts = [
    mac.model,
    mac.osVersion ? `macOS ${mac.osVersion}` : null,
    mac.appVersion ? `v${mac.appVersion}` : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

function macPermissionsSummary(mac: LinkedMac): string {
  const perms = mac.permissions;
  if (!perms) return "";
  const parts: string[] = [];
  if (perms.folderCount > 0) {
    parts.push(perms.folderCount === 1 ? "1 shared folder" : `${perms.folderCount} shared folders`);
  }
  if (perms.grantedBots.length > 0) {
    parts.push(`Allowed: ${perms.grantedBots.join(", ")}`);
  }
  if (perms.screenPermission) {
    parts.push(`Screen: ${perms.screenPermission}`);
  }
  return parts.join(" · ");
}

/**
 * The person's Macs linked with WildBots for Mac, each with Revoke. Hidden while the server has
 * Mac links turned off, and while the list cannot be read: Settings stays usable either way.
 */
export function MacSettings() {
  const [macs, setMacs] = useState<LinkedMac[] | null>(null);
  const [revoking, setRevoking] = useState<LinkedMac | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const fetchMacs = useCallback(async () => {
    const listed = await request("GET /mac/devices");
    setMacs(listed.available ? listed.devices : null);
  }, []);
  const load = useCallback(
    async (explicit = false) => {
      if (explicit) {
        setRefreshing(true);
        setError("");
      }
      try {
        await fetchMacs();
      } catch (failure) {
        setMacs((current) => current);
        if (explicit) {
          setError(
            failure instanceof Error
              ? failure.message
              : "Could not refresh linked Macs. Try again.",
          );
        }
      } finally {
        if (explicit) setRefreshing(false);
      }
    },
    [fetchMacs],
  );
  useEffect(() => {
    const controller = new AbortController();
    void request("GET /mac/devices", { signal: controller.signal })
      .then((listed) => {
        if (!controller.signal.aborted) setMacs(listed.available ? listed.devices : null);
      })
      .catch(() => {
        /* Initial probe fails quietly when Mac linking is unavailable. */
      });
    return () => {
      controller.abort();
    };
  }, []);
  if (!macs) return null;
  const revoke = async (mac: LinkedMac) => {
    setBusy(true);
    setError("");
    try {
      await request("DELETE /mac/devices/:id", { params: { id: mac.id } });
      setMacs((current) => current?.filter((candidate) => candidate.id !== mac.id) ?? null);
      setRevoking(null);
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "The Mac could not be unlinked. Try again.",
      );
      setRevoking(null);
      void load(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="settings-heading-row">
        <h3 className="settings-heading">Macs</h3>
        <Button
          type="button"
          className="ghost compact"
          disabled={refreshing || busy}
          onClick={() => void load(true)}
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      <div className="settings-group" role="group" aria-label="Linked Macs">
        {macs.length === 0 ? (
          <div className="settings-row">
            <span className="row-text">
              <span className="row-label">No Macs linked</span>
              <small>
                Link one with WildBots for Mac so your personal assistants can work on it.
              </small>
            </span>
          </div>
        ) : (
          macs.map((mac) => {
            const details = macDetails(mac);
            const permissions = macPermissionsSummary(mac);
            return (
              <div className="settings-row" key={mac.id}>
                <span className="row-text">
                  <span className="row-label">{mac.name}</span>
                  <small>{macStatus(mac)}</small>
                  {details && <small>{details}</small>}
                  {permissions && <small>{permissions}</small>}
                </span>
                <Button
                  type="button"
                  className="danger"
                  id={`revoke-${mac.id}`}
                  onClick={() => setRevoking(mac)}
                >
                  Revoke
                </Button>
              </div>
            );
          })
        )}
      </div>
      {error && (
        <p className="settings-footnote" role="alert">
          {error}
        </p>
      )}
      <p className="settings-footnote">
        Only your personal assistants can use your Macs, and only as each Mac allows.
      </p>
      {revoking && (
        <SettingsConfirmation
          title={`Revoke ${revoking.name}?`}
          detail="It disconnects at once, stops what assistants are running there and must be linked again to be used."
          confirmLabel="Revoke"
          cancelLabel="Keep linked"
          danger
          busy={busy}
          fallbackFocus="#settings-title"
          onCancel={() => setRevoking(null)}
          onConfirm={() => void revoke(revoking)}
        />
      )}
    </>
  );
}
