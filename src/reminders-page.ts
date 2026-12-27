/** The signed-in page where the person makes the link their phone takes waiting reminders with (see reminders.ts). */
import { page } from './ui.js';

const css = `
.card { background: var(--theirs); border: 1px solid var(--rule); border-radius: 14px; padding: 18px; margin: 0 0 18px; }
.card h2 { margin-bottom: 10px; }
.row { display: flex; gap: 18px; flex-wrap: wrap; align-items: center; margin-top: 14px; }
button[disabled] { opacity: 0.6; cursor: default; }
.ok { color: var(--action); font-weight: 600; }
textarea.link { width: 100%; min-height: 96px; font: 0.86rem/1.4 ui-monospace, monospace; padding: 10px; border-radius: 10px; border: 1px solid var(--rule); background: var(--paper, transparent); color: inherit; overflow-wrap: anywhere; }
`;

// No template literals in here on purpose: this is plain browser JS embedded in a TS template string.
const JS = `
var app = document.getElementById('app'), busy = false, fresh = '';
function h(tag, attrs, kids) {
  var e = document.createElement(tag);
  Object.keys(attrs || {}).forEach(function (k) {
    if (k === 'text') e.textContent = attrs[k]; else if (k === 'cls') e.className = attrs[k]; else if (k === 'on') e.onclick = attrs[k]; else e.setAttribute(k, attrs[k]);
  });
  (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
  return e;
}
function api(path, post) {
  return fetch('/pair/reminders' + path, { method: post ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + T, 'content-type': 'application/json' }, body: post ? '{}' : undefined })
    .then(function (r) { if (r.status === 401) { location.href = '/setup'; throw new Error('signed out'); } return r.json(); });
}
function fail(msg) { var e = document.getElementById('err'); if (e) e.textContent = msg; }
function send(path, button) {
  if (busy) return;
  busy = true; var was = button.textContent; button.disabled = true; button.textContent = 'Um instante...'; fail('');
  function back(msg) { busy = false; button.disabled = false; button.textContent = was; fail(msg); }
  api(path, true).then(function (j) {
    if (j.error) return back(j.error);
    busy = false; fresh = j.url || ''; show(j.status);
  }, function () { back('O servidor não respondeu. Tente de novo.'); });
}
function quando(ts) { return new Date(ts * 1000).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); }
function show(s) {
  app.innerHTML = '';
  app.appendChild(h('h1', { text: 'Lembretes do painel' }));
  var err = h('p', { cls: 'err', id: 'err', role: 'alert' });
  var sobre = h('p', { cls: 'muted', text: 'O painel deixa os lembretes numa fila neste servidor. Um atalho no seu iPhone busca a fila por um endereço privado e cria os lembretes no app Lembretes. O endereço abre só essa fila, nunca as suas mensagens.' });
  if (fresh) {
    var box = h('textarea', { cls: 'link', id: 'link', readonly: 'readonly', 'aria-label': 'Endereço do atalho' });
    box.value = fresh;
    var copy = h('button', { cls: 'primary', type: 'button', text: 'Copiar endereço', on: function () {
      var b = this;
      function done() { b.textContent = 'Copiado'; }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(fresh).then(done, function () { box.select(); });
      else { box.select(); document.execCommand('copy'); done(); }
    } });
    app.appendChild(h('div', { cls: 'card' }, [
      h('h2', { text: 'Endereço criado' }),
      h('p', { text: 'Copie agora e cole no atalho. Ele não aparece de novo: se perder, crie outro.' }),
      box, h('div', { cls: 'row' }, [copy]),
      h('p', { cls: 'muted', text: 'Guarde como uma senha. Quem tiver este endereço consegue ler e esvaziar a fila de lembretes.' }),
    ]));
  }
  if (s.link) {
    app.appendChild(h('div', { cls: 'card' }, [
      h('h2', { text: 'Ligado' }), sobre,
      h('p', { cls: 'ok', text: s.waiting === 1 ? '1 lembrete esperando o iPhone' : s.waiting + ' lembretes esperando o iPhone' }),
      h('p', { cls: 'muted', text: s.asked ? 'O iPhone buscou a fila pela última vez em ' + quando(s.asked) + '.' : 'O iPhone ainda não buscou a fila.' }),
      s.given ? h('p', { cls: 'muted', text: 'Última entrega: ' + s.given.n + (s.given.n === 1 ? ' lembrete' : ' lembretes') + ' em ' + quando(s.given.at) + '.' }) : null,
      err,
      h('div', { cls: 'row' }, [
        h('button', { cls: 'text', type: 'button', text: 'Trocar endereço', on: function () { if (confirm('Criar outro endereço? O atual deixa de funcionar e o atalho precisa do novo.')) send('/link', this); } }),
        h('button', { cls: 'text', type: 'button', text: 'Desligar', on: function () { if (confirm('Desligar? O endereço deixa de funcionar e o que estiver na fila é apagado.')) send('/off', this); } }),
      ]),
    ]));
  } else {
    app.appendChild(h('div', { cls: 'card' }, [
      h('h2', { text: 'Desligado' }), sobre, err,
      h('button', { cls: 'primary', type: 'button', text: 'Criar endereço do atalho', on: function () { send('/link', this); } }),
    ]));
  }
  app.appendChild(h('p', { cls: 'muted' }, [h('a', { href: '/', text: 'Voltar' })]));
}
api('').then(show, function () {});
`;

export function remindersPage(token: string) {
  const js = (v: unknown) => JSON.stringify(v ?? null).replace(/</g, '\\u003c');
  return page('Lembretes', `<div id="app" aria-live="polite"></div>`, { css, script: `var T = ${js(token)};\n${JS}` });
}
