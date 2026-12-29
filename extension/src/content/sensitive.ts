// Class 3: fields agents never type into (passwords, payment cards, security and one-time codes).

const AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year']);
const WORDS = /\b(password|passwd|passcode|pass word|passwort|kennwort|adgangskode|contrase(n|ñ)a|mot de passe|pwd|card ?num(ber)?|card ?no|cc ?num(ber)?|credit ?card|debit ?card|kortnummer|cvv2?|cvc2?|csc|security ?code|card verification|one ?time ?(code|password|passcode|pin)|otp|totp|2fa|mfa ?code|verification ?code|authentication ?code|sms ?code)\b/i;
const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color', 'search', 'hidden']);

export function isSensitiveField(el: Element | null): boolean {
  if (!el)
    return false;
  const isInput = el.tagName === 'INPUT';
  if (!isInput && el.tagName !== 'TEXTAREA' && !(el as HTMLElement).isContentEditable)
    return false;
  const type = isInput ? ((el as HTMLInputElement).type || 'text').toLowerCase() : '';
  if (type === 'password')
    return true;
  if (NOT_TEXT.has(type))
    return false;
  if ((el.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/).some(t => AUTOCOMPLETE.has(t)))
    return true;
  const security = (getComputedStyle(el) as any).webkitTextSecurity;
  if (security && security !== 'none')
    return true;
  const root = el.getRootNode() as Document | ShadowRoot;
  const labelledBy = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => id && root.getElementById?.(id)?.textContent);
  const labels = Array.from((el as HTMLInputElement).labels ?? []).map(l => l.textContent);
  const text = [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), ...labelledBy, ...labels]
    .filter(Boolean).join(' | ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ');
  return WORDS.test(text);
}
