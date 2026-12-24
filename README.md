<p align="center"><img src="site/icon-180.png" width="96" height="96" alt=""></p>
<h1 align="center">iBridgeX</h1>
<p align="center">La parte "con il cavo" del sideloading, in una pagina web.<br>
<a href="https://iamgasgass.github.io/iBridgeX/">iamgasgass.github.io/iBridgeX</a> · <a href="#english">English</a></p>

iBridgeX accoppia l'iPhone al Mac, firma con il tuo Apple Account e installa [iLoader X](https://github.com/iamgasgass/iLoaderX), SideStore, LiveContainer, AltStore, Madeira o un tuo IPA. Le app ricevono da sole il file di accoppiamento. iLoader X e SideStore ricevono anche il certificato, e da lì proseguono sull'iPhone, senza computer.

## Uso

Sul Mac, nel Terminale:

```sh
curl -fsSL https://iamgasgass.github.io/iBridgeX/companion.sh | sh
```

Si apre la pagina, già collegata al cavo. Collega l'iPhone, scegli l'app, tocca **Installa**.

Servono macOS 13.3 o successivo, Safari 16.4 (o Chrome o Firefox aggiornati) e il cavo.

## Cosa fa

- **Accoppiamento**: record lockdown e, da iOS 17.4, chiavi di remote pairing. Il file si salva intero o diviso nei due record.
- **Consegna** del file alle app che lo leggono: StikDebug, SideStore, Feather, Protokolle e altre.
- **Installazione**: iLoader X, SideStore e LiveContainer (stabile o nightly), AltStore, Madeira, IPA a scelta.
- **Account**: accesso con verifica in due passaggi, certificati (vedi, revoca), App ID (vedi, elimina), team gratuiti e a pagamento.
- **Modalità sviluppatore**: la fa comparire in Impostazioni.

## Com'è fatto

Nessuna dipendenza: né da installare, né nel codice.

| Parte | Dove | Cosa fa |
|---|---|---|
| Pagina | `site/` | Quello che vedi. HTML, CSS e JavaScript senza librerie. |
| Motore | `src/` → `engine.js` | Tutto il lavoro, in un Web Worker: crittografia, TLS, lockdownd, remote pairing, accesso Apple, firma, installazione. |
| Companion | `site/companion.sh`, `companion.pl` | Dà alla pagina ciò che un browser non può avere, con il Perl e il `curl` di macOS: il collegamento a `usbmuxd`, le richieste ad Apple e GitHub, una cartella. |

Una pagina web non può raggiungere un iPhone via cavo né parlare con i server di Apple: per questo serve il Companion. Ascolta solo su `127.0.0.1`, risponde solo a chi ha la chiave creata a ogni avvio, e controlla lo SHA-256 di ogni file del sito prima di usarlo.

## Dati

La password serve nella pagina per la prova SRP: non viene inviata né salvata. L'accesso, la chiave di firma e i file di accoppiamento stanno in `~/Library/Application Support/iBridgeX`, leggibili solo dal tuo utente. Il server anisette, a tua scelta, non riceve né email né password.

Per rimuovere tutto: **Impostazioni › Cancella tutto**, poi elimina quella cartella.

## Sviluppo

```sh
node build.js                  # crea dist/
node --test test/*.test.js     # i test
```

Serve solo Node 22 (e `openssl`, `perl`, `curl`, `unzip` per i test). I test usano un iPhone e un'Apple simulati, con OpenSSL e la crittografia di Node come controprova. `test/page.test.js` prova la pagina in un browser vero se Playwright è già presente, altrimenti viene saltato.

I test non sostituiscono la prova su un iPhone reale.

---

<h2 id="english">English</h2>

iBridgeX pairs an iPhone with your Mac, signs with your Apple Account and installs iLoader X, SideStore, LiveContainer, AltStore, Madeira or an IPA of yours, handing each app its pairing file. Run the line above in Terminal: the page opens, connected to the cable. The page is in English and Italian.

It has no dependencies. The engine is plain JavaScript in a Web Worker; the Companion is a script run by macOS's own Perl and `curl`, which gives the page `usbmuxd`, HTTPS to Apple and GitHub, and a folder. It listens on `127.0.0.1` only and answers only with the key made at each start.

## Licenza · License

[MIT](LICENSE). Crediti e licenze di terzi in [NOTICE.md](NOTICE.md). iBridgeX non è affiliato ad Apple.
