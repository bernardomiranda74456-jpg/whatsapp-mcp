/**
 * A page that hands one reminder to the Shortcuts app on an iPhone. A page shown inside another app often may not
 * open another app's link itself, but it may open a web page, and a web page in the browser may. So the panel links
 * here, and this page opens the shortcut.
 *
 * The reminder comes in the address after the #, which browsers never send to a server: this Worker sees no title,
 * date or note, and logs none. The page runs one shortcut, by a fixed name, and nothing else.
 */
const SHORTCUT = 'Lembrete do painel';

const PAGE = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Criar lembrete</title>
<style>
:root{color-scheme:light dark}
[hidden]{display:none!important}
body{margin:0;font:17px/1.45 system-ui,-apple-system,sans-serif;background:Canvas;color:CanvasText}
main{max-width:520px;margin:auto;padding:32px 20px}
h1{font-size:28px;line-height:1.1;margin:0 0 18px}
p{margin:0 0 8px;overflow-wrap:anywhere}
#t{font-weight:600}
#ok{margin-top:22px;font-weight:600}
#de{color:inherit}
.m{opacity:.7;font-size:15px}
a.b{display:flex;align-items:center;justify-content:center;min-height:52px;margin:22px 0 14px;border-radius:10px;background:CanvasText;color:Canvas;font-weight:700;text-decoration:none}
</style></head><body><main>
<h1>Criar lembrete</h1>
<p id="t"></p><p id="d" class="m"></p>
<a id="go" class="b" hidden>Abrir no Atalhos</a>
<p id="f" class="m" hidden>Se o iPhone perguntar, toque em Abrir. Depois pode fechar esta página.</p>
<p id="ok" hidden>Lembrete entregue ao app Atalhos. Pode fechar esta página.</p>
<p class="m" id="re" hidden><a id="de" href="#">Não criou? Tentar de novo</a></p>
<p id="e" class="m"></p>
</main><script>
(function(){
var $=function(i){return document.getElementById(i)},j=null;
try{j=JSON.parse(decodeURIComponent(location.hash.slice(1)))}catch(e){}
var s=function(v,n){return typeof v==='string'?v.slice(0,n):''};
var t=j?s(j.titulo,200).trim():'',d=j?s(j.data,40):'',n=j?s(j.nota,200):'',w=new Date(d);
if(!t||!/^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d[+-]\\d\\d:\\d\\d$/.test(d)||isNaN(w)){$('e').textContent='Este endereço não traz um lembrete. Abra pelo botão Criar lembrete do painel.';return}
// the reminder has been read: take it out of the address bar and the history
try{history.replaceState(null,'',location.pathname)}catch(e){}
$('t').textContent=t;
$('d').textContent=w.toLocaleString('pt-BR',{weekday:'short',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});
var u='shortcuts://run-shortcut?name='+encodeURIComponent(${JSON.stringify(SHORTCUT)})+'&input=text&text='+encodeURIComponent(JSON.stringify({titulo:t,data:d.slice(0,19),nota:n}));
var mostra=function(feito){$('go').hidden=$('f').hidden=feito;$('ok').hidden=$('re').hidden=!feito};
$('go').href=u;mostra(false);
// once this page has left the screen the shortcut has the reminder: take the button away, so a second tap on the way
// back does not make a second reminder
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='hidden')mostra(true)});
$('de').onclick=function(e){e.preventDefault();mostra(false)};
// try once without a tap; where the browser wants a tap first, the button is there
setTimeout(function(){location.href=u},250);
})();
</script></body></html>`;

export function shortcutPage(): Response {
  return new Response(PAGE, { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', // small, and a fix must reach the phone at once
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex',
  } });
}
