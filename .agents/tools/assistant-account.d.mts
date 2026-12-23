export interface HostAccount {
  uid: number;
  groups: string[];
}
export const PRIVILEGED_GROUPS: string[];
export function assistantAccount(
  assistant: { shared: boolean; savedAccount?: string; ownerEmail?: string },
  configured: { sharedOsUser?: string; memberOsUsers?: Readonly<Record<string, string>> },
): string | undefined;
export function accountRefusal(name: string, found: HostAccount | undefined): string | undefined;
export function hostAccount(
  name: string,
  files?: { passwd?: string; group?: string },
): HostAccount | undefined;
