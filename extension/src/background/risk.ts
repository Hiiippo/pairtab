// Class 2 ("sensitive") detection by the label of what is about to be used. Pure, so it is easy to
// test and extend. Label matching can miss unusual wording and icon-only buttons; see the README.

export interface Risk { kind: string; verb: string; matched: string }

/** Characters that show as nothing but keep a word from being read. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

const RISKY: Array<{ kind: string; verb: string; re: RegExp }> = [
  { kind: 'purchase', verb: 'buy something or start a payment', re: /\b(buy( it)? now|buy|purchase|place (your |my )?order|complete (your )?(purchase|order|checkout)|confirm (and )?pay|pay now|pay|proceed to (checkout|payment)|start (my |your )?(free )?trial|subscribe( now)?|donate|book now|reserve now|confirm (booking|purchase|order))\b|\bpagar\b|\bcomprar\b|realizar pedido|tramitar pedido|finalizar compra|\bkøb\b|\bbetal\b/i },
  { kind: 'money', verb: 'move money', re: /\b(transfer|withdraw|send money|wire|cash out|make (a )?payment)\b|\btransferir\b|\benviar dinero\b/i },
  { kind: 'send', verb: 'send or publish something', re: /\b(send( message| email| reply| invite)?|post( reply| comment| now)?|publish|tweet|reply all|submit (application|review|order|payment)|share now|go live|deploy to production)\b|\benviar\b|\bpublicar\b|\bpublicér\b|\budgiv\b/i },
  { kind: 'delete', verb: 'delete something', re: /\b(delete|permanently|erase|destroy|empty (the )?trash|close (my |your )?account|deactivate|cancel (my |your )?(subscription|membership|account|order)|unsubscribe)\b|\beliminar\b|\bborrar\b|darse de baja|\bslet\b/i },
  { kind: 'account', verb: 'change account or permission settings', re: /\b(authori[sz]e|grant( access)?|allow access|approve|(change|update|reset|save( new)?) (password|email( address)?)|(enable|disable|turn (on|off)) (two.factor|2fa|mfa)|(add|remove|invite|revoke) (member|user|admin|collaborator|owner|access|token|key)|invite|revoke|(create|generate|regenerate) (new )?((access |api |personal access )?token|(api |secret )?key)|make (public|private)|sign out (of )?(all|everywhere)|transfer ownership)\b/i },
  // Broader words, after the entries above so that those still say what is being asked.
  { kind: 'purchase', verb: 'buy something or start a payment', re: /\b(order now|check ?out|upgrade)\b|\bbestil\b/i },
  { kind: 'money', verb: 'move money', re: /\brefund\b/i },
  { kind: 'send', verb: 'send, publish or commit to something', re: /\b(deploy|merge|accept (the |this )?invit(e|ation)|sign (the |this )?(contract|agreement))\b/i },
  { kind: 'delete', verb: 'delete or remove something', re: /\b(remove|discard|reset|move to (the )?(trash|bin)|clear (all( data)?|data|history))\b|\bfjern\b|\bopsig\b/i },
];

/** What a dialog says about the outcome is telling too: "If not, it is deleted." */
const DIALOG_ONLY = /\b(deleted|deleting|deletion|erased|removed|removal)\b|\bslettes\b/i;

export function classifyDialog(text: string): Risk | null {
  const risk = classifyRisk(text);
  if (risk)
    return risk;
  const m = DIALOG_ONLY.exec(text.normalize('NFKC').replace(UNSEEN, ''));
  return m ? { kind: 'delete', verb: 'delete or remove something', matched: m[0] } : null;
}

export function classifyRisk(text: string): Risk | null {
  const seen = text.normalize('NFKC').replace(UNSEEN, '');
  // Ids and data attributes such as "delete-account" or "buyNow" count like words.
  const words = `${text} ${seen} ${seen.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')}`;
  for (const r of RISKY) {
    const m = r.re.exec(words);
    if (m)
      return { kind: r.kind, verb: r.verb, matched: m[0] };
  }
  return null;
}
