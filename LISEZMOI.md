# Booster Club : mise en ligne sur Netlify

Ce dossier contient le jeu et un petit serveur pour jouer entre amis : **échanges de cartes** et **enchères**.
Tout est hébergé chez Netlify : le site, les fonctions serveur, le stockage (Netlify Blobs) et les comptes (Netlify Identity).

```
public/index.html          le jeu
public/vendor/identity.js  la connexion (e-mail + mot de passe)
netlify/functions/api.mjs  la fonction serveur (adresse /api/…)
lib/core.mjs               les règles des échanges et des enchères
netlify.toml, package.json la configuration de Netlify
```

> ⚠️ Le glisser-déposer « Netlify Drop » ne suffit pas : il ne publie pas les fonctions serveur.
> Il faut passer par GitHub, comme expliqué ci-dessous (c'est gratuit, et ensuite chaque mise à jour se publie toute seule).

## 1. Mettre le projet sur GitHub (5 min)

1. Crée un compte sur **github.com** si tu n'en as pas.
2. En haut à droite : **+ → New repository**. Nom : `tcg-booster`. Tu peux le laisser **Private**. Clique **Create repository**.
3. Sur la page du dépôt vide, clique le lien **uploading an existing file**.
4. Dézippe l'archive sur ton ordinateur, ouvre le dossier `tcg-booster-netlify`, sélectionne **tout son contenu**
   (`public`, `netlify`, `lib`, `netlify.toml`, `package.json`, `package-lock.json`) et glisse-le dans la page.
   Les dossiers doivent apparaître avec leur nom (`public/index.html`, etc.).
5. En bas, clique **Commit changes**.

## 2. Publier sur Netlify (3 min)

1. Va sur **app.netlify.com** et connecte-toi (le plus simple : « Sign up with GitHub »).
2. **Add new project → Import an existing project → GitHub**, autorise Netlify, puis choisis le dépôt `tcg-booster`.
3. Ne change rien aux réglages (ils sont lus dans `netlify.toml`) et clique **Deploy**.
4. Au bout d'une minute, ton site est en ligne à une adresse du type `https://nom-au-hasard.netlify.app`.
   Tu peux la renommer dans **Project configuration → Change project name**.

## 3. Activer les comptes joueurs (2 min)

1. Dans ton projet Netlify, ouvre la section **Identity** et clique **Enable Identity**.
2. Dans ses réglages (**Registration**), choisis :
   - **Open** : n'importe qui ayant le lien peut créer un compte ;
   - **Invite only** : toi seul invites tes amis par e-mail (bouton **Invite users**). Ils recevront un lien pour choisir leur mot de passe.
3. Par défaut, chaque joueur doit confirmer son adresse par e-mail. Entre amis, tu peux cocher
   **Autoconfirm** (dans *Emails* ou *Registration*) pour s'en passer.

Le stockage (Netlify Blobs) n'a besoin d'aucun réglage : il est créé automatiquement.

## 4. Jouer

1. Ouvre ton adresse `https://….netlify.app`, onglet **Échanges**.
2. Crée ton compte, puis choisis un pseudo.
3. Envoie le lien à tes amis. Pour proposer un échange à quelqu'un, il doit s'être connecté au moins une fois
   (c'est ce qui partage sa collection avec les autres joueurs).

### Comment ça marche

- **Échanges** : tu choisis un joueur, les cartes et Éclats que tu donnes, et ce que tu veux de sa collection.
  Ce que tu donnes est mis de côté ; s'il refuse ou si tu annules, tout te revient.
- **Enchères** : prix de départ libre, durée 1 h, 6 h, 24 h ou 48 h, 10 ventes en cours maximum par joueur.
  Ta mise est réservée tant que tu mènes, et te revient si quelqu'un surenchérit (au moins +5 %).
  Une mise dans les 2 dernières minutes prolonge l'enchère de 2 minutes.
  Le vendeur paie une taxe de 5 %. Sans offre, la carte revient au vendeur.
- Les cartes et Éclats reçus arrivent par **courrier**, récupéré automatiquement à l'ouverture de l'onglet
  et toutes les minutes.
- La collection reste enregistrée **dans le navigateur** de chaque joueur. Le serveur garde seulement
  les objets en cours d'échange ou de vente, et une copie de la collection pour que les autres puissent choisir quoi demander.
  C'est un mode « entre amis » : il fait confiance à chaque appareil.

## Club, duels et notifications

- **Amis** : on s'ajoute par pseudo (demande à accepter). Seuls les amis voient l'activité et la collection
  d'un joueur, et peuvent lui proposer un échange ou un duel.
- **Marché** (onglet à part) : toutes les ventes aux enchères en cours, de tous les joueurs. Vendeurs et
  enchérisseurs restent anonymes, sauf pour leurs amis.
- **Club** : classement de tes amis, fil d'activité (belles cartes, extensions complétées, duels) avec réactions,
  et la page de chaque ami (sa vitrine, ses doublons qui te manquent, ses souhaits).
- **Duels** : chacun ouvre un booster offert du même jeu, le meilleur score gagne les deux mises.
  Sans réponse sous 48 h, la mise revient au joueur qui a lancé le défi.
- **Notifications sur téléphone** (Web Push) : rien à configurer. Les clés sont créées automatiquement
  au premier usage et gardées dans le stockage du site. On peut aussi les fixer avec les variables
  d'environnement `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` et `VAPID_SUBJECT` (une adresse `mailto:`).
  Sur iPhone, il faut d'abord installer l'appli sur l'écran d'accueil.
- **Version de test** (GitHub Pages, branche `dev`) : le mode en ligne y tourne en **démo**, dans le navigateur,
  avec trois amis simulés. Rien n'y est envoyé sur Internet.

## Bon à savoir

- **Ta progression actuelle** est enregistrée pour l'adresse où tu ouvres le jeu. Une partie commencée
  depuis le fichier sur ton ordinateur n'apparaîtra pas sur le site Netlify (et inversement).
- **Mettre à jour le jeu** : sur GitHub, ouvre le dossier `public`, **Add file → Upload files**, dépose le nouveau
  `index.html` et valide. Netlify republie automatiquement en une minute.
- Les échanges et ventes terminés sont effacés du serveur au bout de 14 jours.
- Ouvert depuis le fichier (sans Netlify), le jeu reste entièrement jouable en solo ; seul l'onglet Échanges est inactif.
