/** The few pages the server shows a person itself: sign-in, the visualisation password, a result. */

type Lang = 'en' | 'nl' | 'de';

const T = {
  en: {
    signInTitle: 'Connect to {server}',
    wants: '{client} wants to connect to your Loxone home.',
    sees: 'It will see what your Loxone user may see, and nothing more.',
    back: 'Afterwards you go back to {host}.',
    user: 'Loxone user name',
    password: 'Password',
    allowControl: 'Also allow operating devices (lights, blinds, heating…) within the rules set on {server}. Doors, gates and alarms always ask you first.',
    readOnlyNote: 'Read only: operating devices is switched off on {server}.',
    allow: 'Connect',
    cancel: 'Cancel',
    passwordNote: 'Your password is used once, to get a Loxone token for this connection. It is not stored.',
    wrong: 'The user name or password is not right.',
    tooMany: 'Too many attempts. Wait a few minutes and try again.',
    unreachable: 'The Miniserver could not be reached: {error}',
    visuTitle: 'Visualisation password',
    visuButton: 'Confirm',
    visuWrong: 'That password is not right.',
    doneTitle: 'Done',
    done: 'You can close this window and go back to your assistant.',
    cancelled: 'Cancelled. Nothing was done.',
    expired: 'This request has expired. Start again from your assistant.',
  },
  nl: {
    signInTitle: 'Verbinden met {server}',
    wants: '{client} wil verbinding maken met je Loxone-woning.',
    sees: 'Het ziet wat jouw Loxone-gebruiker mag zien, en niets meer.',
    back: 'Daarna ga je terug naar {host}.',
    user: 'Loxone-gebruikersnaam',
    password: 'Wachtwoord',
    allowControl: 'Ook apparaten laten bedienen (licht, rolluiken, verwarming…) binnen de regels van {server}. Bij deuren, poorten en alarm word je altijd eerst gevraagd.',
    readOnlyNote: 'Alleen lezen: bedienen staat uit op {server}.',
    allow: 'Verbinden',
    cancel: 'Annuleren',
    passwordNote: 'Je wachtwoord wordt één keer gebruikt om een Loxone-token voor deze verbinding te krijgen. Het wordt niet bewaard.',
    wrong: 'De gebruikersnaam of het wachtwoord klopt niet.',
    tooMany: 'Te veel pogingen. Wacht een paar minuten en probeer het opnieuw.',
    unreachable: 'De Miniserver is niet bereikbaar: {error}',
    visuTitle: 'Visualisatiewachtwoord',
    visuButton: 'Bevestigen',
    visuWrong: 'Dat wachtwoord klopt niet.',
    doneTitle: 'Klaar',
    done: 'Je kunt dit venster sluiten en teruggaan naar je assistent.',
    cancelled: 'Geannuleerd. Er is niets gedaan.',
    expired: 'Dit verzoek is verlopen. Begin opnieuw vanuit je assistent.',
  },
  de: {
    signInTitle: 'Mit {server} verbinden',
    wants: '{client} möchte sich mit deinem Loxone-Zuhause verbinden.',
    sees: 'Es sieht, was dein Loxone-Benutzer sehen darf, und nicht mehr.',
    back: 'Danach geht es zurück zu {host}.',
    user: 'Loxone-Benutzername',
    password: 'Passwort',
    allowControl: 'Auch Geräte bedienen lassen (Licht, Beschattung, Heizung…) im Rahmen der Regeln von {server}. Bei Türen, Toren und Alarm wirst du immer zuerst gefragt.',
    readOnlyNote: 'Nur lesen: Bedienen ist auf {server} ausgeschaltet.',
    allow: 'Verbinden',
    cancel: 'Abbrechen',
    passwordNote: 'Dein Passwort wird einmal verwendet, um ein Loxone-Token für diese Verbindung zu erhalten. Es wird nicht gespeichert.',
    wrong: 'Benutzername oder Passwort ist nicht richtig.',
    tooMany: 'Zu viele Versuche. Warte ein paar Minuten und versuche es erneut.',
    unreachable: 'Der Miniserver ist nicht erreichbar: {error}',
    visuTitle: 'Visualisierungspasswort',
    visuButton: 'Bestätigen',
    visuWrong: 'Dieses Passwort ist nicht richtig.',
    doneTitle: 'Fertig',
    done: 'Du kannst dieses Fenster schließen und zu deinem Assistenten zurückkehren.',
    cancelled: 'Abgebrochen. Es wurde nichts getan.',
    expired: 'Diese Anfrage ist abgelaufen. Beginne erneut in deinem Assistenten.',
  },
} as const;

export type TextKey = keyof (typeof T)['en'];

/** The person's language from `Accept-Language` (English when none fits). */
export function language(acceptLanguage: string | undefined): Lang {
  for (const part of (acceptLanguage ?? '').split(',')) {
    const code = part.trim().slice(0, 2).toLowerCase();
    if (code === 'nl' || code === 'de' || code === 'en') return code;
  }
  return 'en';
}

export function t(lang: Lang, key: TextKey, vars: Record<string, string> = {}): string {
  return T[lang][key].replace(/\{(\w+)\}/g, (_, name: string) => escapeHtml(vars[name] ?? ''));
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f5f7;--panel:#fff;--text:#16181d;--muted:#5d6470;--line:#dfe2e7;--accent:#2f7d4f;--danger:#b42318}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--panel:#171a20;--text:#e7e9ee;--muted:#9aa1ad;--line:#2a2f38;--accent:#4cb27a;--danger:#f97066}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(420px,calc(100vw - 32px));background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:24px}
h1{font-size:17px;margin:0 0 12px}p{margin:0 0 10px;color:var(--muted)}p.lead{color:var(--text)}
label{display:block;font-size:12px;color:var(--muted);margin:14px 0 4px}
input[type=text],input[type=password]{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:transparent;color:var(--text);font:inherit}
.check{display:flex;gap:8px;align-items:flex-start;margin:16px 0 0;color:var(--text);font-size:13px}.check input{margin-top:3px}
.row{display:flex;gap:8px;margin-top:20px}button{flex:1;padding:9px;border-radius:6px;border:1px solid var(--line);background:transparent;color:var(--text);font:inherit;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.error{color:var(--danger);margin-top:12px}.note{font-size:12px;margin-top:16px}
`;

function page(lang: Lang, title: string, body: string): string {
  return `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

export interface SignInPage {
  lang: Lang;
  server: string;
  client: string;
  redirectHost: string;
  request: string;
  action: string;
  offerControl: boolean;
  controlOff: boolean;
  user?: string;
  error?: string;
}

export function signInPage(p: SignInPage): string {
  const v = { server: p.server, client: p.client, host: p.redirectHost };
  return page(
    p.lang,
    t(p.lang, 'signInTitle', v),
    `<h1>${t(p.lang, 'signInTitle', v)}</h1>
<p class="lead">${t(p.lang, 'wants', v)}</p>
<p>${t(p.lang, 'sees', v)} ${t(p.lang, 'back', v)}</p>
<form method="post" action="${escapeHtml(p.action)}" autocomplete="on">
<input type="hidden" name="request" value="${escapeHtml(p.request)}">
<label for="u">${t(p.lang, 'user')}</label><input id="u" type="text" name="username" autocomplete="username" required autofocus value="${escapeHtml(p.user ?? '')}">
<label for="p">${t(p.lang, 'password')}</label><input id="p" type="password" name="password" autocomplete="current-password" required>
${p.offerControl ? `<label class="check"><input type="checkbox" name="control" value="1" checked><span>${t(p.lang, 'allowControl', v)}</span></label>` : ''}
${p.controlOff ? `<p class="note">${t(p.lang, 'readOnlyNote', v)}</p>` : ''}
${p.error ? `<p class="error">${escapeHtml(p.error)}</p>` : ''}
<div class="row"><button type="submit" name="decision" value="cancel">${t(p.lang, 'cancel')}</button><button class="primary" type="submit" name="decision" value="allow">${t(p.lang, 'allow')}</button></div>
</form>
<p class="note">${t(p.lang, 'passwordNote')}</p>`,
  );
}

export function visuPage(p: { lang: Lang; message: string; action: string; error?: string }): string {
  return page(
    p.lang,
    t(p.lang, 'visuTitle'),
    `<h1>${t(p.lang, 'visuTitle')}</h1>
<p class="lead">${escapeHtml(p.message)}</p>
<form method="post" action="${escapeHtml(p.action)}">
<label for="p">${t(p.lang, 'visuTitle')}</label><input id="p" type="password" name="password" autocomplete="off" required autofocus>
${p.error ? `<p class="error">${escapeHtml(p.error)}</p>` : ''}
<div class="row"><button type="submit" name="decision" value="cancel" formnovalidate>${t(p.lang, 'cancel')}</button><button class="primary" type="submit" name="decision" value="allow">${t(p.lang, 'visuButton')}</button></div>
</form>`,
  );
}

export function messagePage(lang: Lang, key: 'done' | 'cancelled' | 'expired'): string {
  return page(lang, t(lang, 'doneTitle'), `<h1>${t(lang, key === 'done' ? 'doneTitle' : 'cancel')}</h1><p>${t(lang, key)}</p>`);
}
