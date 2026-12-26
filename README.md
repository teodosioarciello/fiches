# ArCoChips

Fiches virtuali per giocare in presenza, senza legami con un gioco specifico.

## Pubblicazione da GitHub con Cloudflare

GitHub conserva il codice, Cloudflare Workers lo esegue. Basta il piano gratuito.

1. Carica il contenuto di questa cartella nella radice di un repository GitHub (`wrangler.jsonc` deve stare in cima).
2. Crea un account su dash.cloudflare.com e apri Workers & Pages.
3. Crea un'applicazione importando il repository GitHub. Il nome del Worker deve essere `fiches`, il comando di deploy `npx wrangler deploy`, quello di build vuoto.
4. Conferma: l'indirizzo finisce in `workers.dev`.

Ogni push sul ramo principale aggiorna l'app. Le partite in corso restano salvate.

## Prova sul proprio computer

Con Node.js 22 o successivo: `npm install`, poi `npm run dev`. Per giocare dai telefoni sulla stessa rete apri l'app usando l'IP del computer e la porta 8787, non `localhost`: il QR riporta l'indirizzo che stai usando.

## Gestione dei tavoli

La pagina `/gestione` elenca i tavoli, cambia host, elimina tavoli e limita la creazione di nuovi. Senza chiave non mostra nulla. La chiave sta dopo il `#` nel link privato; nel codice c'è solo la sua impronta (`ADMIN_HASH` in `src/worker.js`).

Per cambiarla: genera una chiave casuale lunga (`openssl rand -base64 24 | tr '+/' '-_'`), calcola l'impronta con `printf %s 'CHIAVE' | sha256sum`, sostituisci `ADMIN_HASH` e pubblica. Il vecchio link smette di funzionare. Non scrivere mai la chiave nel repository.

Il Worker si chiama ancora `fiches`: rinominarlo cambierebbe l'indirizzo e perderebbe i tavoli aperti.

## Note

- Ogni stanza è un Durable Object con memoria permanente. Si cancella dopo circa 7 giorni di inattività.
- Il server nasconde davvero gli stack: ai telefoni degli altri il numero non arriva. Chi segue tutte le puntate può comunque ricostruirlo.
- Con un all-in inferiore alla puntata massima, il piatto si divide da solo in principale e laterali. L'app non sa chi ha passato la mano: chi assegna sceglie il vincitore.
- Gli importi sono in euro e contati in centesimi interi. L'app tiene solo i conti: non gestisce pagamenti.
- Con la regola "Non oltre il piatto" una puntata non può superare il piatto, tranne quando è vuoto (quota iniziale).
- Solo l'host (chi crea la stanza, o chi riceve il ruolo) può assegnare il piatto.
- I posti al tavolo si impostano nelle regole, da 2 a 20.
- Tre viste: Tutto, Tavolo, Solo io. A telefono girato si parte da Solo io; ogni orientamento ricorda la propria scelta.
- Le mosse conservate sono le ultime 600, filtrabili per giocatore e tipo.
- "Punta" dichiara la puntata a tutti; poi chi punta sceglie TRASFERISCI (va nel piatto) o ANNULLA. Chi vince usa "Preleva", che chiude anche la sua puntata.
- "Preleva" azzera le puntate del giro e quindi anche la divisione in piatti laterali.
- `public/qrcode.js` è qrcode-generator 1.4.4 di Kazuhiko Arase, licenza MIT.
