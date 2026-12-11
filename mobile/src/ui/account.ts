export type ConnectionStatus = "connected" | "disconnected" | "connecting" | "reconnecting";

export function normalizeLoginEmail(email: string): string {
  return email.trim();
}

export function canSubmitLogin(email: string, password: string, pending: boolean): boolean {
  return Boolean(normalizeLoginEmail(email) && password && !pending);
}

export function isConnecting(status: ConnectionStatus): boolean {
  return status === "connecting" || status === "reconnecting";
}
