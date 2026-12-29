// What the owner did, written to the audit log next to what agents did.

import { bridge } from './bridge';

export function ownerDid(action: string, detail: { site?: string; agent?: string; label?: string; textLength?: number } = {}): void {
  bridge.send({ t: 'audit', entry: { actor: 'owner', agent: detail.agent ?? 'all', action, result: 'ok', site: detail.site, label: detail.label?.slice(0, 80), textLength: detail.textLength } });
}
