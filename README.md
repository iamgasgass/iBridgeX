<p align="center"><img src="site/icon-180.png" width="96" height="96" alt=""></p>
<h1 align="center">iBridgeX</h1>
<p align="center">La parte "con il computer" del sideloading, in una pagina web.<br>
<a href="https://iamgasgass.github.io/iBridgeX/">iamgasgass.github.io/iBridgeX</a> · <a href="#english">English</a></p>

iBridgeX prende il posto del computer con cui un iPhone si accoppia: si fa accoppiare, firma con il tuo Apple Account e installa [iLoader X](https://github.com/iamgasgass/iLoaderX), SideStore, LiveContainer, AltStore, Madeira o un tuo IPA. Le app ricevono da sole il file di accoppiamento. iLoader X e SideStore ricevono anche il certificato, e da lì proseguono sull'iPhone, senza computer.

## Uso

### Sull'iPhone, senza computer

In [a-Shell mini](https://apps.apple.com/app/id1543537943) o [a-Shell](https://apps.apple.com/app/id1473805438):

```sh
curl -fsSL https://iamgasgass.github.io/iBridgeX/iphone.sh | sh
```

1. La pagina si apre in a-Shell. Tocca **Accoppia con iBridgeX**.
2. In Impostazioni › Privacy e sicurezza › Modalità sviluppatore iBridgeX compare come un computer: toccalo e scrivi il codice della finestrella.
3. Attiva il loopback: [WireGuard](https://apps.apple.com/app/id1441195209) con `Loopback.conf`, che trovi in File › Su iPhone › a-Shell › iBridgeX, oppure Clash Mi già configurato per iLoader X.
4. Scegli l'app, tocca **Installa**.

| iOS | Accoppiamento |
|---|---|
| 27 e successivi | iBridgeX fa da computer, tutto sull'iPhone |
| 17.4 – 26.x | si importa un file di accoppiamento creato una volta su un computer |
| prima di 17.4 | come sopra, con il record lockdown |

**Record lockdown.** Serve alla Connessione diretta di iLoader X. In **Accoppiamento › Record lockdown › Richiedilo** iBridgeX lo chiede all'iPhone, senza computer, in tutti i modi che `lockdownd` prevede: come fa un computer e con un PIN (`CUPairingCreate`, il pairing senza cavo di Apple), sulla sua porta e nel tunnel. Lo salva solo se l'iPhone lo emette e, quando `lockdownd` risponde sulla sua porta, solo dopo averci aperto una sessione. Se iOS rifiuta tutto, la pagina elenca ogni risposta.

Nel tunnel iBridgeX prova il `Pair` e il PIN sul canale `remote.trusted` e anche su quello `remote.untrusted`, e salva in **File › Su iPhone › a-Shell › iBridgeX › iBridgeX-services.txt** l'elenco dei servizi che l'iPhone espone, per cercare una via in base a ciò che c'è davvero.

Finora su iOS 27 e 28 ogni via è stata rifiutata: sulla porta 62078 `lockdownd` chiude la connessione, nel tunnel il `Pair` dà `InvalidHostID`, e al PIN l'iPhone non risponde (quel pairing è documentato solo per Apple TV). Fino a quando non si trova un servizio che lo conceda, il record lockdown si crea con un Mac e il cavo, una volta sola: iBridgeX, **Accoppiamento › Solo lockdown**, poi importa quel file in iLoader X o nell'iBridgeX sull'iPhone. Da iOS 26.4 in poi il resto del sideloading non ha bisogno del lockdown: basta il remote pairing, che iBridgeX crea sull'iPhone stesso.

### Su un Mac, con il cavo

Nel Terminale:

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
| Companion per iPhone | `site/iphone.sh`, `companion.py` | Con il Python di a-Shell: le connessioni all'iPhone stesso, l'annuncio sul Wi-Fi, la porta di WireGuard, le richieste ad Apple e GitHub, una cartella. |
| Companion per Mac | `site/companion.sh`, `companion.pl` | Dà alla pagina ciò che un browser non può avere, con il Perl e il `curl` di macOS: il collegamento a `usbmuxd`, le richieste ad Apple e GitHub, una cartella. |

Sull'iPhone la parte del computer sta in `src/phone/`: l'annuncio, il pair-setup, il tunnel (TLS-PSK, CDTunnel, TCP su IPv6, RSD) e il lato WireGuard del loopback.

Una pagina web non può aprire queste connessioni né parlare con i server di Apple: per questo serve il Companion. Ascolta solo su `127.0.0.1`, risponde solo a chi ha la chiave creata a ogni avvio, e controlla lo SHA-256 di ogni file del sito prima di usarlo. Sull'iPhone apre una porta sul Wi-Fi solo mentre si accoppia.

## Dati

La password serve nella pagina per la prova SRP: non viene inviata né salvata. L'accesso, la chiave di firma e i file di accoppiamento stanno in `~/Library/Application Support/iBridgeX` sul Mac, leggibili solo dal tuo utente, o in `Documents/.ibridgex` di a-Shell sull'iPhone. Il server anisette, a tua scelta, non riceve né email né password.

Per rimuovere tutto: **Impostazioni › Cancella tutto**, poi elimina quella cartella, o a-Shell.

## Sviluppo

```sh
node build.js                  # crea dist/
node --test test/*.test.js     # i test
```

Serve solo Node 22 (e `openssl`, `perl`, `python3`, `curl`, `unzip` per i test). I test usano un iPhone e un'Apple simulati, con OpenSSL e la crittografia di Node come controprova. `test/page.test.js` e `test/page-phone.test.js` provano la pagina in un browser vero se Playwright è già presente, altrimenti vengono saltati.

I test non sostituiscono la prova su un iPhone reale.

---

<h2 id="english">English</h2>

iBridgeX takes the place of the computer an iPhone pairs with: it pairs, signs with your Apple Account and installs iLoader X, SideStore, LiveContainer, AltStore, Madeira or an IPA of yours, handing each app its pairing file. From iOS 27 it needs no computer: run the first line above in a-Shell, pair in Settings › Privacy & Security › Developer Mode with the code it shows, turn on the WireGuard loopback, install. From iOS 17.4 to 26 it takes a pairing file made once on a computer. On a Mac, run the other line in Terminal and plug in the cable. A lockdown record is normally given only over a cable: on the iPhone iBridgeX can ask for it, and keeps it only if the iPhone accepts. The page is in English and Italian.

It has no dependencies. The engine is plain JavaScript in a Web Worker; the Companion is a script run by macOS's own Perl and `curl`, or by a-Shell's Python, which gives the page `usbmuxd` or the iPhone's own ports, HTTPS to Apple and GitHub, and a folder. It listens on `127.0.0.1` only and answers only with the key made at each start.

## Licenza · License

[MIT](LICENSE). Crediti e licenze di terzi in [NOTICE.md](NOTICE.md). iBridgeX non è affiliato ad Apple.
