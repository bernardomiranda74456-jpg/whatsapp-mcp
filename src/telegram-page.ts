/** The signed-in page that links a Telegram account: app id and hash, phone, the code, and the password if there is one. */
import { page } from './ui.js';

const css = `
.card { background: var(--theirs); border: 1px solid var(--rule); border-radius: 14px; padding: 18px; margin: 0 0 18px; }
.card h2 { margin-bottom: 10px; }
.field { margin: 0 0 14px; }
.field small { display: block; color: var(--muted); font-size: 0.86rem; margin-top: 6px; }
.row { display: flex; gap: 18px; flex-wrap: wrap; align-items: center; margin-top: 14px; }
ol.how { margin-bottom: 16px; }
button[disabled] { opacity: 0.6; cursor: default; }
.ok { color: var(--action); font-weight: 600; }
`;

// No template literals in here on purpose: this is plain browser JS embedded in a TS template string.
const JS = `
var app = document.getElementById('app'), busy = false, last = null;
function h(tag, attrs, kids) {
  var e = document.createElement(tag);
  Object.keys(attrs || {}).forEach(function (k) {
    if (k === 'text') e.textContent = attrs[k]; else if (k === 'cls') e.className = attrs[k]; else if (k === 'on') e.onclick = attrs[k]; else e.setAttribute(k, attrs[k]);
  });
  (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
  return e;
}
function api(path, body) {
  return fetch('/pair/telegram' + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + T, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(function (r) { if (r.status === 401) { location.href = '/setup'; throw new Error('signed out'); } return r.json(); });
}
function field(id, label, attrs, note) {
  var input = h('input', Object.assign({ id: id, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }, attrs || {}));
  return h('div', { cls: 'field' }, [h('label', { for: id, text: label }), input, note ? h('small', { text: note }) : null]);
}
function val(id) { var e = document.getElementById(id); return e ? e.value.trim() : ''; }
function send(path, body, button) {
  if (busy) return;
  busy = true; var was = button.textContent; button.disabled = true; button.textContent = 'Working...'; fail('');
  function back(msg) { busy = false; button.disabled = false; button.textContent = was; fail(msg); }
  api(path, body).then(function (j) {
    if (j.error) return back(j.error); // what was typed stays in the form
    busy = false; show(j.status || j);
  }, function () { back('No answer from the server. Try again.'); });
}
function fail(msg) { var e = document.getElementById('err'); if (e) e.textContent = msg; }
function show(s) {
  last = s; app.innerHTML = '';
  app.appendChild(h('h1', { text: 'Telegram' }));
  var err = h('p', { cls: 'err', id: 'err', role: 'alert' });
  if (s.linked) {
    app.appendChild(h('div', { cls: 'card' }, [
      h('h2', { text: 'Linked' }),
      h('p', { cls: 'ok', text: s.name + (s.username ? ' (@' + s.username + ')' : '') }),
      h('p', { cls: 'muted', text: 'Your agent can list chats, read and search messages. It cannot send, delete or mark anything as read.' }),
      err,
      h('div', { cls: 'row' }, [h('button', { cls: 'text', type: 'button', text: 'Unlink Telegram', on: function () {
        if (confirm('Unlink? The session is ended on Telegram and erased from this server.')) send('/unlink', {}, this);
      } })]),
    ]));
  } else if (s.step === 'code') {
    var b1 = h('button', { cls: 'primary', type: 'button', text: 'Confirm code', on: function () { send('/code', { code: val('code') }, this); } });
    app.appendChild(h('div', { cls: 'card' }, [
      h('h2', { text: 'Type the code' }),
      h('p', { cls: 'muted', text: 'Telegram sent a code to ' + (s.phone || 'your number') + '. It arrives in the Telegram app itself, in the chat called Telegram, or by SMS.' }),
      field('code', 'Code', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '8' }),
      err, b1,
      h('div', { cls: 'row' }, [h('button', { cls: 'text', type: 'button', text: 'Start over', on: function () { show({ linked: false, step: 'start', hasApp: true }); } })]),
    ]));
  } else if (s.step === 'password') {
    var b2 = h('button', { cls: 'primary', type: 'button', text: 'Sign in', on: function () { send('/password', { password: document.getElementById('pw').value }, this); } });
    app.appendChild(h('div', { cls: 'card' }, [
      h('h2', { text: 'Two-step verification password' }),
      h('p', { cls: 'muted', text: 'Your account has two-step verification. The password is used once, to prove to Telegram that it is you, and is not kept.' }),
      field('pw', 'Password', { type: 'password', autocomplete: 'off' }),
      err, b2,
    ]));
  } else {
    var b0 = h('button', { cls: 'primary', type: 'button', text: 'Send code', on: function () {
      send('/start', { apiId: val('apiId'), apiHash: val('apiHash'), phone: val('phone') }, this);
    } });
    app.appendChild(h('div', { cls: 'card' }, [
      h('h2', { text: 'Link your account' }),
      h('ol', { cls: 'how' }, [
        h('li', { text: 'Open my.telegram.org, sign in with your number and tap API development tools.' }),
        h('li', { text: 'Create the app (any name) and copy its api_id and api_hash here.' }),
        h('li', { text: 'Give your number. Telegram sends a code to your app.' }),
      ]),
      field('apiId', 'api_id', { inputmode: 'numeric', placeholder: s.hasApp ? 'already saved' : '' }),
      field('apiHash', 'api_hash', { placeholder: s.hasApp ? 'already saved' : '' }, 'Kept encrypted, under the same key as your messages.'),
      field('phone', 'Your Telegram number', { inputmode: 'tel', placeholder: '+55 21 99999 9999', autocomplete: 'tel' }),
      err, b0,
    ]));
  }
  app.appendChild(h('p', { cls: 'muted' }, [h('a', { href: '/', text: 'Back to the dashboard' })]));
}
api('').then(show, function () {});
`;

export function telegramPage(token: string) {
  const js = (v: unknown) => JSON.stringify(v ?? null).replace(/</g, '\\u003c');
  return page('Telegram', `<div id="app" aria-live="polite"></div>`, { css, script: `var T = ${js(token)};\n${JS}` });
}
