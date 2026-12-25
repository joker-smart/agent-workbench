import { execFileSync } from 'node:child_process';

const SERVICE_NAME = 'agent-workbench';

/**
 * Sec 4.8, 6.4, 11: API Keys are stored ONLY in OS Keychain (macOS `security` CLI)
 * or protected in-memory test store — NEVER in SQLite, cards, logs, or exports.
 */
export class KeychainService {
  private readonly memoryFallback = new Map<string, string>();
  private readonly useOsKeychain: boolean;

  constructor(options?: { useOsKeychain?: boolean }) {
    this.useOsKeychain =
      options?.useOsKeychain ?? (process.platform === 'darwin' && process.env.NODE_ENV !== 'test');
  }

  public setSecret(credentialRef: string, secretValue: string): void {
    if (!credentialRef || !secretValue) {
      throw new Error('凭证引用名称和密钥值不能为空');
    }
    if (!this.useOsKeychain) {
      this.memoryFallback.set(credentialRef, secretValue);
      return;
    }
    try {
      // -U updates existing item if present
      execFileSync(
        'security',
        ['add-generic-password', '-a', credentialRef, '-s', SERVICE_NAME, '-w', secretValue, '-U'],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );
    } catch {
      // Fallback to memory if keychain is locked in headless session
      this.memoryFallback.set(credentialRef, secretValue);
    }
  }

  public getSecret(credentialRef: string): string | null {
    if (!credentialRef) return null;
    if (this.memoryFallback.has(credentialRef)) {
      return this.memoryFallback.get(credentialRef) ?? null;
    }
    if (!this.useOsKeychain) return null;
    try {
      const out = execFileSync(
        'security',
        ['find-generic-password', '-a', credentialRef, '-s', SERVICE_NAME, '-w'],
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      return out.trim() || null;
    } catch {
      return null;
    }
  }

  public deleteSecret(credentialRef: string): void {
    this.memoryFallback.delete(credentialRef);
    if (!this.useOsKeychain) return;
    try {
      execFileSync('security', ['delete-generic-password', '-a', credentialRef, '-s', SERVICE_NAME], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch {
      // ignore if not found
    }
  }

  public hasSecret(credentialRef: string | null): boolean {
    if (!credentialRef) return false;
    return this.getSecret(credentialRef) !== null;
  }
}
