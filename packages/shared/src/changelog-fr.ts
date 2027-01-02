import type { ChangelogEntry } from "./changelog.js";

export const frEntries: ChangelogEntry[] = [
  {
    version: "0.26.0",
    highlights: [
      "Ouvrez un éditeur d’extension compatible dans sa propre fenêtre, puis rattachez-le sans perdre vos modifications.",
      "Essayez le thème d’une extension pendant 15 secondes. Sans confirmation, le thème précédent est rétabli automatiquement.",
      "Collez dans votre message le lien d’une session d’un autre projet local pour partager un extrait de la conversation.",
      "Prévisualisez une compétence avant de l’importer pour un seul sous-agent personnalisé. Les autres rôles n’en héritent pas.",
      "Gérez les modèles et modifiez les réglages de conversation et de comportement depuis un navigateur associé disposant du contrôle total.",
      "Faites-en plus depuis un navigateur associé : consultez les plans, gérez les projets, les tâches planifiées et les extensions, et utilisez le navigateur intégré de l’ordinateur.",
      "Les connexions du navigateur et des hôtes distants se rétablissent d’elles-mêmes après une mise en veille ou un changement de réseau.",
      "Lorsque la zone de saisie est vide, appuyez sur Alt+Enter (Option+Enter sur Mac) pour envoyer le premier message ordinaire en attente.",
      "Les hôtes distants quittent le statut expérimental : associez un autre PI-Desktop ou aiuo-host directement via RACP chiffré dans la page Hôtes distants repensée.",
      "La WebUI adopte la densité de l’application de bureau à la souris, conserve vos brouillons sur mobile avec des gestes tactiles et affiche images de session, formules LaTeX, notes de bas de page et code coloré.",
      "Alt+Space trouve les applications Windows par nom localisé, pinyin ou nom d’exécutable, avec des icônes plus nettes, jusqu’à 64 raccourcis épinglés et un effet givré sous Windows et macOS.",
      "Choisissez la taille, la qualité, l’arrière-plan ou le format des images sur les modèles compatibles, et consultez les messages d’erreur expurgés du fournisseur en cas d’échec.",
      "Sélectionnez 日本語 dans Paramètres → Apparence → Langue pour profiter de l’interface et des notes de version en japonais, avec détection automatique sur les systèmes en japonais.",
      "Les menus, cartes au survol et sessions actives des Experts de session suivent la langue de l’application lorsque des traductions existent et se mettent à jour instantanément au changement de langue.",
      "Faites défiler ou utilisez Flèche bas au-delà des 50 premiers résultats @ pour charger la suite à la demande dans un espace local complet ; des messages plus clairs distinguent les clés API réservées au client officiel et les échecs de téléchargement d’image, et les onglets partagés du gestionnaire de fichiers restent inactifs jusqu’à leur sélection.",
      "Le remplacement d’un dossier de projet existant ne crée plus de doublons, la complétion de fichiers @ indexe et recherche désormais tous les dossiers d’un groupe de projets, et les téléchargements d’URL d’images générées suivent les routes proxy système, personnalisées et PAC.",
    ],
  },
  {
    version: "0.25.2",
    date: "2026-12-27",
    highlights: [
      "Ajoutez une instruction après /compact pour résumer la conversation en cours avant d’envoyer la tâche.",
      "Invoquez des Session Experts versionnés depuis les extensions activées : leur avatar et leurs détails apparaissent à côté du sélecteur de permissions, et le choix est verrouillé dès le premier message envoyé.",
      "Agent et PTC sont les modes de base, tandis que Plan et Goal partagent un seul emplacement de tâche exclusif ; saisissez /plan ou /goal, ou utilisez le menu +, pour épingler une puce de tâche au début d'un brouillon conservé en mémoire jusqu'à l'envoi.",
      "Votre historique est conservé. Les modes personnalisés sont retirés et les plans et objectifs inachevés de la version précédente sont archivés sans être repris.",
      "Utilisez Cmd+F sur Mac ou Ctrl+F sous Windows et Linux pour chercher dans les messages chargés de la conversation. Entrée et Maj+Entrée permettent de parcourir les résultats.",
      "Dans le sélecteur de modèles, faites glisser la taille du contexte pour réduire la limite de chaque modèle réglable jusqu’à 128K. Double-cliquez pour la réinitialiser.",
      "Envoyez les rapports périodiques à une conversation existante dont l’espace de travail et le mode correspondent.",
      "Dans les paramètres, recherchez les services d’IA configurés par nom, compte, URL ou identifiant de modèle.",
      "Sur votre téléphone, ouvrez le contexte de session dans la WebUI du réseau local pour consulter la branche, les fichiers modifiés et l’avancement des tâches.",
    ],
  },
  {
    version: "0.25.1",
    date: "2026-12-21",
    highlights: [
      "Les tâches Bash en arrière-plan et les sous-agents continuent de fonctionner d’un tour à l’autre sans bloquer le tour en cours, et leurs résultats reviennent automatiquement dans un nouveau tour.",
      "Lors de la réécriture d’une conversation, s’il est impossible de confirmer l’arrêt du travail en arrière-plan, la réécriture s’arrête désormais sur une erreur au lieu de tronquer la transcription pendant que des résultats peuvent encore arriver.",
      "Les contrôles Arrêter de Task, des sous-agents et des tâches en arrière-plan partagent un même état occupé dans TaskDock, les vues détaillées et le composeur ; les avis d’échec d’arrêt restent dans leur conversation.",
      "Les cartes de contexte de session changent de session plus vite, se redimensionnent plus proprement, ne s’ouvrent automatiquement qu’à l’arrivée d’un nouveau contexte et gèrent les changements de mise en page plus doucement.",
      "Le gestionnaire de fichiers intégré ajoute l’ancrage à la barre latérale gauche ou droite et des aperçus Markdown.",
      "L’utilisation de l’ordinateur sous Windows reconnaît les fenêtres élevées par leur niveau d’intégrité : les fenêtres du même niveau fonctionnent, tandis que les fenêtres de niveau supérieur et les champs de mot de passe restent protégés.",
      "La compaction automatique compte désormais les mises à jour prévues des messages système et des schémas d’outils avant de décider de compacter, évitant les requêtes trop volumineuses.",
      "Windows peut désormais se connecter par authentification SSH par mot de passe avec un client OpenSSH compatible, et la création de projet distant distingue les dossiers refusés ou absents des échecs de connexion, y compris pour les chemins saisis à la main.",
      "Public WebUI est désormais disponible séparément sous Paramètres → Système : définissez un mot de passe et pointez un proxy inverse HTTPS sur la même machine vers l'upstream affiché. Aucun domaine ou IP fixes ne sont nécessaires ; le port LAN conserve son adresse directe et ses contrôles d'appairage, et explique les requêtes de proxy refusées.",
      "Dans le navigateur intégré, choisissez Sélectionner un élément puis cliquez sur un élément pour joindre son HTML au brouillon en cours ; examinez ou supprimez le fichier avant l'envoi et appuyez sur Échap pour annuler la sélection.",
      "Les plugins de confiance peuvent figer leurs propres instructions système par session, mode et fenêtre de contexte ; la restauration d'une session réutilise les sections autorisées sans figer les règles de Desktop ni les hooks dynamiques des autres plugins.",
      "Les améliorations officielles peuvent inclure un aperçu borné de la mémoire utilisateur et projet lorsque le rappel IA est activé : l'aperçu reste fixe entre les tours et les redémarrages jusqu'au prochain point de contrôle du contexte, le rappel lit les faits actuels, y compris dans les conversations en arrière-plan, et les écritures IA restent une option séparée.",
      "La vue Artefacts de session du gestionnaire de fichiers regroupe les versions enregistrées par fichier ou tour d'utilisateur, indépendamment de Git : comparez le texte conservé, révélez l'original ou enregistrez une nouvelle copie, y compris dans les conversations sans projet.",
      "Les commandes Bash locales d'un tour de session reçoivent désormais un PI_OUTPUT_DIR par exécution pour les livrables générés, tandis que l'hôte conserve des versions de fichiers bornées séparément du scratch, des modifications de l'espace de travail et du retour arrière de revue.",
      "Les conversations Desktop peuvent changer de modèle et de niveau de réflexion pendant une tâche active : la sélection enregistrée s'applique à la prochaine requête normale au modèle, en préservant le flux actuel et ses nouvelles tentatives, les outils et résultats déjà lancés, ainsi que la même conversation et le même tour.",
      "Le composeur indique si le changement de modèle est en file d'attente ou si sa livraison a échoué ou est inconnue ; les tâches qui se terminent avant une autre requête conservent le choix pour le prochain tour de l'utilisateur, les sous-agents existants gardent leur propre modèle, et Pi natif, les sessions de Host distant et les environnements sans interface conservent leurs capacités actuelles.",
      "Les plugins disposant d'un accès en lecture à l'espace de travail peuvent découvrir le répertoire scratch de la session locale active sans modifier les dossiers enregistrés du projet.",
      "Sous Windows, les liens et images de chat conservent les séparateurs de chemin avant la ponctuation, afin que les fichiers des répertoires de session .pi-desktop s'ouvrent au chemin prévu.",
      "Les axes de typographie des réponses sont désormais indépendants : la taille du texte de réponse redimensionne la réponse IA, ses blocs de code et la bulle de saisie, tandis que la taille du texte d'interface ne déplace que l'interface, et les sélecteurs de police de réponse et de code appliquent leur propre police au lieu d'hériter de la pile de l'interface. Une installation qui n'avait qu'une taille d'interface conserve la taille de transcription déjà affichée, et les sauvegardes portables ainsi que la synchronisation de configuration transportent désormais la taille de réponse, la police de réponse et le marqueur des axes typographiques.",
      "Le gestionnaire de fichiers intégré passe en 0.16.0 : les artefacts de session prennent désormais en charge les vues arborescente et en liste avec un contrôle tout développer/tout réduire, et la vue partage la disposition de l’espace de travail, la navigation par dossier de session et les surfaces d’aperçu.",
      "Les conversations LAN WebUI peuvent choisir le niveau de raisonnement : touchez la puce à côté du modèle pour choisir parmi les niveaux qu'accepte le modèle actuel, y compris depuis la page de nouvelle conversation ; le tour suivant l'utilise sur le téléphone comme sur Desktop.",
    ],
  },
  {
    version: "0.25.0",
    date: "2026-12-19",
    highlights: [
      "Changez de modèle ou de niveau de réflexion pendant qu’une tâche s’exécute : la requête suivante du même tour utilise votre nouveau choix, sans relancer le travail.",
      "Les tâches planifiées proposent des modèles prêts à l’emploi, comme le nettoyage hebdomadaire des worktrees, un rapport de projet hebdomadaire et un résumé GitHub quotidien, qui remplissent le formulaire de création.",
      "Faites glisser le bord inférieur de Sessions récentes dans la barre latérale pour régler sa hauteur. La hauteur et l’état replié sont mémorisés, et d’autres sessions se chargent au défilement.",
      "Dans la zone de saisie, Entrée ou un clic joint un dossier sous forme de carte amovible, et les cartes de fichiers et de dossiers peuvent être copiées et collées dans un brouillon.",
      "Si vous aviez désactivé toutes les tâches planifiées dans les paramètres généraux, les tâches actives reprendront après la mise à jour. Les masquer dans la barre latérale ne les arrête pas. Mettez-les en pause individuellement.",
      "Choisissez la compression pi-desktop, le style Codex ou la stratégie d’un plugin de confiance pour toutes les conversations.",
      "Choisissez PTC dans la zone de saisie ou tapez /ptc-mode pour regrouper les appels d’outils dans un script isolé. Chaque appel respecte vos autorisations.",
      "Survolez la consommation d’une réponse pour voir le cache, la sortie et les appels au modèle. Le panneau de contexte compare la dernière requête, le tour et la session.",
      "Dans Paramètres → Comportement, archivez automatiquement les sessions après 7, 14 ou 30 jours d’inactivité. Les longues listes de la barre latérale se mettent à jour plus efficacement.",
      "Si la fenêtre se fige, choisissez « Recharger l’interface » dans la boîte de dialogue ou le menu de la zone de notification sans interrompre les tâches en cours.",
      "La vue de révision locale colore la syntaxe du code dans les diff enregistrés et suit le thème clair ou sombre.",
      "Computer use fonctionne désormais sous Windows via UI Automation et bascule sur de vraies saisies souris et clavier lorsqu’un contrôle ne propose aucune action d’accessibilité.",
      "Cliquez sur une image de la conversation pour l’afficher dans une visionneuse superposée au chat : parcourez les images de ce message, zoomez par pincement ou avec les commandes de zoom, et déplacez-vous en faisant glisser ou défiler.",
      "Les agents peuvent afficher les captures d’écran et les images enregistrées directement dans la conversation au lieu de seulement renvoyer vers le fichier.",
      "La carte de contexte de session ne s’ouvre d’elle-même que lorsqu’un nouveau contexte arrive, une fois par visite, et les plugins peuvent y afficher des listes compactes.",
      "Les listes de collaboration gardent toutes les sessions de travail accessibles dans une zone défilante, et la session parente indique lorsqu’un travail enfant est en cours.",
      "Les modes personnalisés avec la permission Agent peuvent désormais envoyer et recevoir des messages de collaboration.",
      "Les navigateurs de la WebUI sur le réseau local suivent désormais les permissions d’outils de la session du bureau, et les appareils nouvellement associés peuvent décider de chaque demande d’outil par défaut.",
      "Les réglages MCP signalent les serveurs ignorés parce que l’espace de travail compte déjà 16 serveurs actifs, et l’arrêt d’un ancien serveur pendant sa connexion ne laisse plus de connexion ouverte.",
      "Les très longues conversations s’ouvrent plus vite en chargeant d’abord le contexte récent puis l’historique plus ancien à la demande, et se rétablissent proprement après un enregistrement interrompu.",
      "Le navigateur du panneau de travail affiche l’état de la page actuelle dès que sa barre d’outils apparaît.",
      "Le Dock et la barre des tâches n’affichent plus de compteur de non-lus ; les résultats des tâches apparaissent dans la barre latérale des sessions et dans les notifications système.",
      "Le runtime Pi passe à la version 1.10.0 : davantage d’erreurs temporaires des fournisseurs sont réessayées automatiquement, et les modèles d’image OpenRouter utilisent le point de terminaison sur lequel chacun est servi.",
      "Choisissez GPT-6.3 Astra dans les comptes de l’API OpenAI et de ChatGPT qui le proposent.",
      "Les scripts Codemode peuvent utiliser api() pour consulter les outils et les arguments disponibles dans la session en cours.",
      "Les extensions peuvent afficher des commandes simples dans la conversation sans charger leur propre code d’interface, et charger les composants plus complexes à la demande.",
    ],
  },
  {
    version: "0.24.0",
    date: "2026-11-24",
    highlights: [
      "Associez un téléphone, une tablette ou un ordinateur sur le même réseau local pour reprendre les conversations du bureau, parcourir les projets et changer le modèle de la session depuis un navigateur.",
      "Autorisez un appareil de confiance de la WebUI sur le réseau local à accepter ou à refuser chaque demande d’outil pour ses propres tâches, sans modifier les permissions de la session.",
      "Joignez des fichiers et des images aux messages dans la WebUI sur le réseau local. Le brouillon est conservé en cas d’échec de l’envoi.",
      "La WebUI sur le réseau local s’ouvre sur une nouvelle conversation, créée avec le premier message ; les conversations récentes et les projets se trouvent dans un menu latéral sur téléphone et dans une barre latérale dans les fenêtres de navigateur larges.",
      "Ouvrez le gestionnaire de fichiers une fois pour ajouter son onglet aux autres sessions du projet. Fermer cet onglet ou ouvrir le panneau latéral ne concerne que la session en cours.",
      "Les sauts de ligne ne créent plus de lignes vides ni de caractères invisibles en trop. Annuler restaure une dernière ligne vide supprimée.",
      "Les compétences choisies dans le menu / apparaissent sous forme de pastilles dans le champ de saisie.",
      "Modifiez les rôles et compétences intégrés dans les réglages des Modes, organisez les rôles d'agent privés et limitez les tâches déléguées aux outils et fichiers nécessaires.",
      "Consultez l’état et l’utilisation des sous-agents dans la carte de contexte de session et choisissez Topologie ou Lignes individuelles dans les réglages de conversation.",
      "Les commandes Bash longues rendent la main après une première attente et continuent en arrière-plan ; elles peuvent aussi signaler leur résultat et reprendre une conversation inactive.",
      "Envoyez du texte sélectionné et des références de lignes depuis le Gestionnaire de fichiers vers le Composer, et collez des images comme pièces jointes.",
      "Les plugins peuvent ajouter des entrées à la barre latérale gauche qui s’ouvrent en page centrale, et définir des vues globales, par projet ou par conversation ; les vues de projet restent en place quand vous changez de conversation dans le même projet.",
      "Les anciens serveurs MCP se reconnectent après des erreurs HTTP+SSE temporaires au lieu de devenir inutilisables.",
      "Activez en option les scripts Codemode isolés, avec exécution bornée et aides de modèle ; désactivé par défaut.",
      "Activez le rejeu de blocs de réflexion sans signature pour les modèles personnalisés compatibles Anthropic ; sans activation, le comportement existant reste inchangé.",
      "Les requêtes Chat Completions compatibles Mistral ne reçoivent plus le champ store OpenAI non pris en charge.",
      "Les libellés de projet dans Récent gardent leur place à côté des titres longs ; les projets restent accessibles avec un zoom élevé.",
      "Améliorations des références de fichiers et de lignes du Composer, du collage d'images, de la restauration après compaction et de l'état des fenêtres Windows/macOS.",
      "Corrigé : synchronisation après suppression d'un seul côté, reconnexions MCP, chemins d'outils mal formés et plusieurs problèmes de barre latérale, de sélecteur de modèles et de panneau de plugins.",
    ],
  },
  {
    version: "0.23.0",
    date: "2026-11-19",
    highlights: [
      "Activez OpenAI Fast par modèle et utilisez /fast dans une conversation pour demander un service prioritaire ; les limites d’abonnement peuvent baisser plus vite ou le coût par token augmenter.",
      "Les visualisations intégrées se chargent plus vite grâce à des outils de graphique réutilisables ; les scripts en échec affichent désormais des erreurs utiles au lieu de cartes vides.",
      "Testez les serveurs MCP depuis le dossier du projet sélectionné ; après un test réussi, les sessions du projet peuvent récupérer les connexions inactives en échec.",
      "Après la reconstruction du runtime de l’agent, l’historique conserve le raisonnement du fournisseur et les signatures d’appels de fonction Gemini pour la requête suivante.",
      "L’indicateur de contexte affiche l’estimation compactée dès la fin d’une compression manuelle ou automatique.",
      "Avec une IME chinoise, les commandes slash attendent la validation de la composition et préservent le brouillon au lieu de dupliquer la barre oblique.",
      "Les prompts régénérés gardent leur place après la réponse la plus récente lorsque leur archivage se termine hors de l’historique chargé.",
      "Parcourez la marketplace de plugins dans une liste qui se charge au défilement, triez par recommandés, populaires, récents ou nom, et voyez le nombre de résultats par catégorie ; le dernier catalogue enregistré répond si le centre de plugins est injoignable.",
      "Chaque plugin est désormais rangé sur une étagère bilingue : la marketplace se lit en français ou en chinois et filtre par la même catégorie.",
      "Les détails d'un plugin affichent désormais l’éditeur, le readme et les notes de sécurité du catalogue, qui étaient perdus à la lecture.",
      "Choisissez GPT-6.2 Sol et GPT-6.2 Astra avec OpenAI, ChatGPT, GitHub Copilot, OpenCode et les passerelles qui les publient, avec leurs limites et tarifs publiés.",
      "Les paramètres s’ouvrent désormais dans une boîte de dialogue au-dessus de la page actuelle, la barre latérale place Nouvelle tâche, Planifiées et Marché des plugins en haut, et un court guide de démarrage vous aide à ajouter un modèle et à découvrir le raccourci du lanceur de plugins.",
      "Choisissez les modules affichés dans la barre latérale via Paramètres → Apparence → Modules de la barre latérale : Nouvelle tâche, Planifiées, Marketplace de plugins, sessions épinglées, Sessions, Projets, leurs boutons et la version.",
      "La section Sessions de la barre latérale devient Récentes : toutes les conversations non épinglées, des plus récentes aux plus anciennes, avec Charger plus ; le titre de l'accueil vide affiche aussi une flèche déroulante pour changer de projet.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-08",
    highlights: [
      "Utilisez le moteur Pi 1.5 et consultez les coûts par tour et par session dans les vues d’utilisation.",
      "Stabilisez les longues conversations grâce à une compression du contexte, un traitement des images et une exécution des outils plus sûrs.",
      "Restaurez la disposition des projets et les éditeurs de tâches planifiées, et enregistrez les configurations MCP dans le projet sélectionné.",
      "Laissez l’agent contrôler les applications de bureau via l’utilisation de l’ordinateur, avec autorisations explicites et curseur visible.",
      "Lancez les applications installées et les commandes de plugins depuis un lanceur groupé, et épinglez les applications fréquentes.",
      "Gardez les longues conversations lisibles en repliant les activités terminées et en revenant plus fluidement aux messages récents pendant le chargement de l’historique.",
      "Collez des dossiers dans le champ de rédaction comme références et ouvrez les liens de répertoire directement dans le gestionnaire de fichiers.",
      "Choisissez vos modèles dans un sélecteur repensé à deux volets, avec un accès direct aux réglages du fournisseur.",
      "Orientez une demande vers un sous-agent nommé avec une mention @agent.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-10-24",
    highlights: [
      "Copiez les diagrammes Mermaid en texte SVG ou exportez-les en fichiers SVG autonomes, y compris depuis les aperçus README.",
      "Voyez le coût de chaque tour et de toute la conversation dans l’inspecteur de contexte et la capsule d’usage du tour, l’usage d’abonnement restant distinct des dépenses à l’usage.",
      "Utilisez votre propre vidéo comme animation de démarrage : déposez-en une dans le dossier « startup » ; l’interface apparaît ensuite en fondu.",
      "Les plugins peuvent lister les projets enregistrés et leurs dossiers sans changer de session active.",
      "Le moteur Pi 1.3.0 améliore la validation des appels d’outils et la relecture sécurisée de l’historique.",
      "Activez les visualisations intégrées facultatives dans Paramètres → IA pour afficher des cartes interactives isolées dans les conversations.",
      "Les pages du navigateur de chaque conversation restent disponibles lorsque le panneau est masqué, lors d’un changement de conversation ou d’un rechargement.",
      "Choisissez le mode d’affichage, développez les activités de chaque tour de façon cohérente et consultez sa consommation de tokens.",
      "Affichez le fil d’Ariane du projet au-dessus de la conversation et modifiez le titre sur place.",
      "Le panneau des tâches reste replié entre les conversations ; les plages de lecture des longues conversations se restaurent sans action de chargement supplémentaire.",
      "Les réglages explicites de raisonnement sont conservés et son intensité est correctement transmise aux services officiels DeepSeek.",
      "Les plugins installés s'affichent en cartes dans une grille auto-adaptative, chacune avec une action claire et son état de confiance, de mise à jour et de portée visible.",
      "Consultez les notes et avis publics des plugins du marché et ouvrez le centre de plugins pour en écrire un — l'application de bureau ne se connecte jamais.",
      "Les longues commandes Bash continuent en tâche de fond à la fin du tour, et leur sortie reste consultable.",
      "Les conversations parallèles d’un projet s’exécutent chacune dans un worktree Git isolé.",
      "Gardez la liste Todo à côté du Composer et développez-la pour voir toute la liste.",
      "Seules les tâches de fond lancées par la conversation en cours s’affichent, et supprimer la conversation arrête aussi ses tâches.",
      "La liste Todo et les tâches de fond partagent un même panneau au-dessus du Composer, avec des onglets, un compteur de nouvelles tâches et un seul repli.",
      "Repérez l’étape en cours : un reflet lumineux traverse son texte, et les lignes terminées restent du texte barré tout simple.",
      "Les commandes Bash et le raisonnement s’affichent sur des lignes distinctes dans la conversation.",
      "L’en-tête des projets signale l’activité en cours même lorsque le groupe est replié ; le compteur et la barre d’activité se règlent séparément.",
      "Copiez les détails du projet et de la conversation depuis les sous-menus contextuels de la barre latérale.",
      "Repérez les fichiers par leur chemin relatif complet dans les suggestions @.",
      "Revenez à la même position de lecture en retournant à une longue conversation.",
      "Rouvrez les projets archivés depuis la barre latérale.",
      "Ouvrez les artefacts HTML locaux dans la conversation qui les a créés.",
      "Faites défiler les tableaux Markdown larges sans déformer la conversation.",
      "La conversation reste utilisable lorsqu’un outil renvoie une image trop volumineuse.",
    ],
  },
  {
    "version": "0.20.1",
    "date": "2026-10-13",
    "highlights": [
      "Configurez des points de terminaison personnalisés sans clé API ; dans ce mode, les requêtes n’envoient aucune donnée d’authentification.",
      "Ouvrez des fichiers locaux situés hors d’un dossier de projet dans le navigateur intégré ; les pages Web restent limitées aux fichiers du projet.",
      "Consultez séparément l’attente du fournisseur, la réponse du modèle en continu et le temps des outils principaux, avec les totaux et les pourcentages.",
      "Après l’arrêt d’un tour, le suivant attend la fin du précédent pour éviter le chevauchement des tâches.",
      "Le ZIP portable Windows inclut maintenant le flux de mise à jour afin que les copies installées puissent détecter et télécharger les mises à jour.",
      "Les plugins peuvent interroger les modes de redirection pris en charge par fetch et choisir d’inspecter ou de refuser une redirection sans la suivre ; les appels fetch existants continuent de suivre les redirections par défaut.",
      "Les estimations de compaction des longs textes et du débit de réponse du modèle sont plus précises ; les flux interrompus conservent le repli actuel.",
      "La sélection de texte reste continue lorsqu’elle traverse les fenêtres superposées.",
      "Les menus de projet restent visibles lorsqu’ils sont ouverts depuis les lignes en bas de la barre latérale.",
      "Windows conserve le verrou d’installation pendant la suppression des anciennes sauvegardes.",
    ],
  },
  {
    "version": "0.19.1",
    "date": "2026-10-13",
    "highlights": [
      "En revenant au mode personnalisé, votre adresse proxy enregistrée est restaurée même si le brouillon actuel est vide ou invalide.",
      "Les actions du navigateur expirent et récupèrent lorsque la page ne répond plus, au lieu de rester bloquées indéfiniment.",
    ],
  },
  {
    "version": "0.19.0",
    "date": "2026-10-13",
    "highlights": [
      "Créez des projets SSH depuis l’accueil, parcourez les dossiers distants dans une boîte de dialogue dédiée et choisissez une identité SSH par hôte.",
      "Ajoutez ou retirez des dossiers compatibles d’un projet sans déplacer les conversations existantes de leur espace de travail.",
      "Synchronisez les paramètres choisis entre appareils tout en gardant les listes de projets locales.",
      "Les Hosts distants appairés se mettent à jour vers la version actuelle du bureau via l’installation SSH vérifiée, puis se reconnectent sur place.",
      "Activez ou désactivez les Skills intégrés depuis les paramètres et restaurez les valeurs fournies avec l’application.",
      "La carte de mise à jour affiche la progression du téléchargement et permet de l’annuler ou de réessayer.",
      "Votre proxy personnalisé reste configuré lorsque vous changez de mode réseau.",
      "La suppression d’un message préserve la sortie IA en cours et les autres messages de la conversation.",
      "Les captures d’écran du navigateur récupèrent après un blocage sans laisser la page figée.",
      "Le catalogue de modèles intégré a été actualisé avec de nouveaux modèles et leurs capacités actuelles.",
      "AskTool limite clairement la longueur des questions ; les questions trop longues sont refusées avant l’ouverture de la carte.",
    ],
  },
  {
    "version": "0.18.0",
    "date": "2026-10-09",
    "highlights": [
      "Créez et nommez des projets SSH depuis l’accueil, choisissez les dossiers dans une boîte de dialogue dédiée et gardez les requêtes et identifiants du modèle sur votre ordinateur.",
      "Configurez le classificateur Jev de TypeSafe depuis Ajouter un service et vérifiez la clé API avant de l'enregistrer.",
      "La synchronisation cloud est disponible dans les paramètres de la version empaquetée et porte la mention « expérimental ». Les listes de projets restent sur chaque appareil.",
      "Ajoutez depuis Ajouter un service des fournisseurs de plugins avec clé API, descriptions localisées et découverte des modèles après configuration.",
      "Les actions de plugins autorisées peuvent transformer le brouillon du Composer avec une annulation ; l'amélioration des prompts est désormais un plugin facultatif.",
      "Les détails des outils restent réduits jusqu'à leur ouverture, afin de garder la réponse terminée visible.",
      "Retrouvez les anciennes questions et réponses d’AskTool dans une carte Q&R claire.",
      "Générez les titres de session avec un plugin facultatif ; le premier message reste une solution de repli et les renommages manuels sont prioritaires.",
      "Ouvrez depuis le chat les liens locaux vers des fichiers Markdown dans le gestionnaire intégré, y compris les liens relatifs et les références de ligne.",
      "La liste des modèles du Composer affiche maintenant les limites de contexte configurées.",
      "Les plugins peuvent inspecter ou refuser les redirections réseau ; les appels fetch existants continuent de les suivre par défaut.",
      "Arrêtez un sous-agent en cours depuis sa carte ou ses détails, ou tous ceux de la session en cours, sans arrêter le coordinateur.",
      "Consultez la durée totale de la session, le temps de réponse cumulé du modèle et sa part dans le panneau d'utilisation du contexte.",
      "Un Host distant appairé qui reste en retard sur la version du bureau se met désormais à niveau via la même installation SSH vérifiée et se réappaire sur place, au lieu de simplement vous demander de le mettre à jour.",
    ],
  },
  {
    "version": "0.17.0",
    "date": "2026-10-07",
    "highlights": [
      "Ajoutez des images en ligne pendant la rédaction, puis prévisualisez-les dans la conversation une fois envoyées.",
      "Les références aux conversations s'affichent sous forme de pastilles lisibles et ouvrent directement la session liée.",
      "Choisissez les serveurs MCP et les outils que chaque message peut utiliser.",
      "Retrouvez rapidement les modèles utilisés récemment depuis le sélecteur.",
      "Générez et modifiez des images avec votre compte ChatGPT connecté.",
      "Les fournisseurs de plugins peuvent désormais authentifier les comptes via OAuth.",
      "Utilisez des commandes slash avec espace de noms pour trouver le Skill souhaité.",
      "Développez la liste Todo pour consulter tous les éléments d'une checklist.",
      "Importez des modèles, des Skills et des serveurs MCP depuis leurs pages de paramètres respectives.",
      "Les requêtes aux fournisseurs et aux places de marché respectent le proxy système.",
      "Les longues sorties d'outils s'affichent par pages et les transcriptions se mettent à jour plus vite pour garder un chat fluide.",
      "Un panneau de plugin qui ne termine pas son chargement affiche maintenant clairement son échec.",
    ],
  },
  {
    "version": "0.16.1",
    "date": "2026-10-04",
    "highlights": [
      "Choisissez un emplacement de données personnalisé dans les paramètres, suivez une migration à froid vérifiée et ne nettoyez que les caches régénérables.",
      "Les tâches planifiées peuvent s’exécuter par intervalle : de 5 minutes à 24 heures, compté à partir du moment où la tâche a été activée.",
      "La page des tâches planifiées associe la liste des tâches à la tâche sélectionnée : dernier résultat, prochaine exécution, instruction et historique des exécutions.",
      "La conversation d’une exécution dispose d’une ligne de retour vers sa tâche et son exécution, et chaque tâche choisit si une exécution ouvre une nouvelle conversation ou en poursuit une.",
      "Collez un lien pi-desktop://session/<id> dans le Composer pour confier une conversation à un autre tour.",
      "Ouvrez les références de fichier path:line depuis le chat, le panneau de travail et le gestionnaire de fichiers intégré, et accédez directement à cette ligne.",
      "Le code en ligne qui correspond à un vrai chemin de fichier est désormais un lien cliquable ; les autres codes en ligne et les blocs de code restent du texte simple.",
      "Chaque serveur MCP peut définir son propre délai de connexion (1 à 600 secondes), et le vider rétablit la valeur par défaut.",
      "Les lectures renvoient les fichiers PNG, JPEG, GIF et WebP sous forme d’images, et les résultats d’image des outils MCP et des plugins parviennent aux modèles de vision sous forme de blocs d’image.",
      "Les limites et capacités des modèles du chat proviennent désormais de models.dev, et une fenêtre de contexte que vous avez épinglée vous-même n’est plus écrasée.",
      "La compaction automatique conserve son état de référence : un espace de travail de plan manquant ne met plus fin au tour.",
      "Le runtime de l’agent passe à la ligne Pi 1.0.1, en conservant le comportement des fournisseurs, d’OAuth et des extensions de confiance.",
      "Les outils MCP de l’utilisateur demandent désormais une approbation dans les modes Ask et Accept-edits ; Auto continue de les exécuter sans confirmation.",
      "Les longues sessions restent exploitables par les clients MCP externes : la lecture de session borne ses métadonnées de compaction au lieu de tronquer la réponse.",
      "Les longues conversations restent fluides pendant la diffusion des réponses, sans saut vertical ni ligne de curseur parasite dans les listes imbriquées.",
      "Les copies ou sauvegardes d’un fichier de session n’apparaissent plus comme une seconde conversation.",
      "Supprimer un projet dans un groupe multi-dossiers et détacher un dossier qui contient encore des discussions fonctionnent désormais en toute sécurité.",
      "Sélectionner un dossier appartenant à un groupe de projets fermé rouvre ce groupe au lieu de créer un doublon.",
      "Cliquer sur un tiret du sommaire de la conversation fait défiler jusqu’à ce tour au lieu de revenir en bas.",
      "Une invite envoyée juste avant un changement de session n’apparaît plus deux fois à votre retour.",
      "Les cartes de question sont compactes et se règlent via l’hôte : les réponses parviennent à l’agent, le bouton d’envoi se rétablit et une carte répondue ne revient pas.",
      "Les vues de plugins ancrées, comme le navigateur et le gestionnaire de fichiers, sont masquées tant que des boîtes de dialogue de projet ou des invites d’extension sont ouvertes, et les plugins lancés depuis le Dock retrouvent npm.",
      "Le fait d’ignorer un avis de mise à jour est mémorisé et annule le téléchargement de cette version, qui ne peut donc plus s’installer à la fermeture.",
      "Les transcriptions des exécutions planifiées restent hors de la liste des sessions, du sélecteur rapide et de la zone de notification.",
      "Les modèles retirés ou révoqués restent hors du volet de service actif, tandis que vos liaisons et remplacements enregistrés restent modifiables.",
      "Les outils à la demande restent disponibles pendant toute la session, et les déclarations d’outils sont envoyées une fois par compte afin que les recherches d’outils cessent d’invalider le préfixe de la requête.",
      "Correction d’une fenêtre noire au démarrage, causée par des chunks partagés qui résolvaient la racine de l’application d’un niveau de trop.",
      "Les dépendances de production utilisent désormais les versions corrigées de brace-expansion et js-yaml.",
    ],
  },

  {
    "version": "0.16.0",
    "date": "2026-10-02",
    "highlights": [
      "Live Voice est désormais accessible à tous et les appels démarrent dans la conversation en cours.",
      "Nouvelle liste de tâches par conversation, qui conserve son état de référence même après un redémarrage du service local.",
      "Les notifications ponctuelles s’affichent maintenant dans la pile de toasts commune plutôt que dans des boîtes de dialogue bloquantes.",
      "Les listes de modèles suivent les métadonnées officielles des fournisseurs, ce qui garde les services relais et les noms de modèles exacts.",
      "Ancrez la barre d’appel de Live Voice comme widget de bureau et répondez par la voix à la question ouverte de la conversation liée.",
      "Un appel Live Voice lié à une conversation de travail affiche la question, l’autorisation ou le plan en attente, avec une action qui ouvre cette conversation.",
      "Les plugins peuvent occuper sept emplacements d’interface finalisés et dessiner leurs propres boîtes de dialogue superposées.",
      "Les plugins peuvent lire et réécrire le brouillon du Composer et demander un accès réseau vers n’importe quel hôte lors de l’installation.",
      "L’annulation d’une extension de confiance retire ses commandes SDK, ses mises à jour d’outils, ses sous-processus et ses prompts en attente ; les gestionnaires de démarrage, d’arrêt et de notification ont désormais des attentes bornées.",
      "Les sorties volumineuses des sous-agents sont basculées sur disque et des indications de reprise s’affichent au lieu de faire échouer le tour.",
      "Reprendre un sous-agent ne sélectionne plus la liaison de modèle privée d’une autre définition, et les permissions de délégation révoquées s’appliquent au tour suivant.",
      "Les cartes de topologie des sous-agents et leurs lignes de processus en direct suivent maintenant la largeur de la conversation principale.",
      "Les modèles Claude sur un compte GitHub Copilot s’authentifient avec un jeton Bearer au lieu d’échouer faute d’en-tête Authorization.",
      "Les lignes de fournisseur Google Gemini envoient de nouveau des requêtes (issue #1072).",
      "Supprimer un fournisseur retire aussi la génération d’images par défaut qui lui était liée.",
      "Les modèles OpenAI Codex OAuth peuvent activer la recherche web native hébergée par le fournisseur.",
      "La recherche web hébergée dispose d’un contrat complet de replay et d’estimation, et les historiques écrits avant ce changement de contrat restent utilisables.",
      "La compaction fonctionne de nouveau sur une passerelle qui s’appuie sur un backend Codex.",
      "Copiez des tableaux Markdown individuellement, téléchargez-les en CSV ou dépliez-les pour les lire.",
      "Ouvrez les références de fichiers du chat avec des chemins complets dans les racines de projet, et gardez les liens des messages utilisateur sélectionnables et copiables.",
      "Le curseur de raisonnement du Composer glisse en douceur vers les niveaux choisis au clic ou au clavier, suit le glissement et peint désormais de façon cohérente sa piste remplie et ses surbrillances de survol.",
      "Gardez les longues conversations fluides pendant le streaming et libérez chaque créneau de requête de l’hôte dans un délai limité.",
      "Gardez les connexions MCP fiables : les réponses streamable-HTTP arrivent avant la fermeture du flux SSE, et les chemins d’émetteur OAuth ainsi que les portées de ressources survivent.",
      "Acceptez l’ancienne forme d’outil old_string/new_string que les modèles plus anciens envoient encore à Edit.",
      "Abaissez la taille minimale de la fenêtre à 800×560, limitée à la zone de travail, et supprimez le bord sans cadre de Windows.",
      "Le rechargement du renderer conserve les cartes d’approbation et de question en attente d’une conversation.",
    ],
  },

  {
    "version": "0.15.10",
    "date": "2026-09-28",
    "highlights": [
      "Les plugins de la marketplace s’affichent désormais dans un ordre aléatoire plutôt que par ordre alphabétique.",
    ],
  },

  {
    "version": "0.15.9",
    "date": "2026-09-27",
    "highlights": [
      "Supprime les anciens fichiers d'aide au premier démarrage des paquets macOS DMG et ZIP.",
    ],
  },

  {
    "version": "0.15.6",
    "date": "2026-09-23",
    "highlights": [
      "Activez la recherche native dans vos services DeepSeek, xAI et OpenAI existants sans modifier leurs paramètres de connexion.",
      "Prend en charge GPT-6 Astra, Sol et Luna dans les catalogues de modèles OpenAI et ChatGPT/Codex.",
    ],
  },

  {
    "version": "0.15.5",
    "date": "2026-09-23",
    "highlights": [
      "Prend en charge GPT-6 Astra, Sol et Luna dans les catalogues de modèles OpenAI et ChatGPT/Codex.",
    ],
  },

  {
    "version": "0.15.2",
    "date": "2026-09-21",
    "highlights": [
      "Générez et modifiez des images dans le chat, choisissez un modèle et créez des lots avec la compétence intégrée imagegen.",
      "L'activité des outils suit la largeur de la conversation et contient proprement les libellés longs.",
      "Les pièces jointes collées sont conservées même si le collage se termine après un changement de session.",
      "Le modèle par défaut sélectionné est conservé lors de la modification des fournisseurs, avec un repli sûr s'il est supprimé.",
      "Les sections imbriquées de réflexion et d'activité des outils sont plus faciles à lire, parcourir et restaurer.",
      "Améliore les mises en page du Composer, les contrôles de raisonnement et la cohérence des thèmes de l'espace de travail.",
      "Ajoute un interrupteur optionnel dans Réglages pour réessayer les erreurs réseau et temporaires jusqu’à réussite.",
    ],
  },

  {
    "version": "0.15.1",
    "date": "2026-09-19",
    "highlights": [
      "Appariez et gérez des hôtes distants en SSH depuis les Réglages, avec mot de passe, installation et reconnexion au lancement.",
      "Configurez l'amélioration de prompt (gabarit, modèle et raisonnement) depuis la carte Réglages IA.",
      "Réordonnez les modèles sélectionnés par glisser-déposer, et ajoutez un niveau « omettre la réflexion » sans surcharge fournisseur.",
      "Redimensionnez ou réduisez la barre latérale, et rétablissez la largeur par défaut d'une barre ou d'un panneau d'un double-clic.",
      "Gérez les projets dans une archive groupée avec inspecteur, et importez chaque type depuis son propre établi.",
      "Analysez et importez en lot les skills et serveurs MCP d'autres outils d'agent.",
      "L'extra de la barre de menus macOS reste sur un status item natif, avec des raccourcis de session limités dans le plateau.",
      "Les builds macOS officiels sont signés, notariés, et gèrent les mises à jour in-app.",
      "La DMG macOS signée s'installe en deux icônes ; la note d'ouverture non signée reste uniquement dans le ZIP.",
      "Review ne s'ouvre que sur action explicite, et l'ouverture d'une session atterrit sur le dernier tour.",
      "Une file d'envoi bloquée se rétablit, et les origines de steering falsifiées sont ignorées.",
    ],
  },

  {
    "version": "0.15.0",
    "date": "2026-09-17",
    "highlights": [
      "Réordonnez, modifiez, verrouillez et promouvez les prompts en file pour qu'un message plus tardif parte ensuite.",
      "Clonez un dépôt git depuis la boîte de dialogue de création de projet.",
      "Faites glisser la largeur du contenu de conversation dans la colonne de chat.",
      "Les échecs d'installation du marché des skills affichent un nouvel essai au lieu d'un bouton mort.",
      "Les fournisseurs déclarés par un plugin apparaissent comme des lignes natives, avec clés API et agents personnalisés de confiance.",
      "Les plugins peuvent demander des connexions temps réel, des raccourcis globaux, des permissions de capacité, et un canal officiel avec sauvegardes.",
      "Les plugins peuvent enregistrer des variables de thème, des ressources de thème et un widget flottant transparent.",
      "Supprime un projet avec les sessions qui lui appartiennent, après une seconde confirmation.",
      "Les sous-agents disposent d'une liste ordonnée de modèles de repli ; un sous-agent terminé reprend depuis la même carte Task ; les builtins se basculent dans les Réglages.",
      "Les références de fichiers des lignes d'outils ouvrent la vue ; déplier conserve la lecture ; le survol Plan est une plaque opaque.",
    ],
  },

  {
    "version": "0.14.9",
    "date": "2026-09-17",
    "highlights": [
      "Réordonnez, modifiez, verrouillez et promouvez les prompts en file pour qu'un message plus tardif parte ensuite.",
      "Clonez un dépôt git depuis la boîte de dialogue de création de projet.",
      "Faites glisser la largeur du contenu de conversation dans la colonne de chat.",
      "Les échecs d'installation du marché des skills affichent un nouvel essai au lieu d'un bouton mort.",
      "Les fournisseurs déclarés par un plugin apparaissent comme des lignes natives, avec clés API et agents personnalisés de confiance.",
      "Les plugins peuvent demander des connexions temps réel, des raccourcis globaux, des permissions de capacité, et un canal officiel avec sauvegardes.",
      "Les plugins peuvent enregistrer des variables de thème, des ressources de thème et un widget flottant transparent.",
      "Supprime un projet avec les sessions qui lui appartiennent, après une seconde confirmation.",
      "Les sous-agents disposent d'une liste ordonnée de modèles de repli ; les builtins livrés se basculent dans les Réglages.",
      "Les références de fichiers des lignes d'outils ouvrent la vue ; déplier conserve la lecture ; le survol Plan est une plaque opaque.",
    ],
  },


  {
    "version": "0.14.8",
    "date": "2026-09-14",
    "highlights": [
      "Parcourez et installez des serveurs MCP depuis le registre officiel et des sources configurées par l'utilisateur dans le marché MCP.",
      "Parcourez et installez des skills depuis des catalogues sélectionnés et GitHub dans le marché des Skills, avec HTTPS public et limites de taille.",
      "Livre la vue fichiers comme plugin File Manager intégré, et laisse un plugin fourni conserver une mise à jour du marketplace.",
      "Ajoute un mode aperçu du panneau de travail, relève le plancher de la colonne de chat à 450px et priorise MainChat dans la disposition à trois colonnes.",
      "Découvre des sessions indépendantes, envoie des messages de collaboration appartenant à l'hôte et ouvre les liens de collaboration.",
      "Les sous-agents peuvent hériter des outils du parent, les builtins fournis apparaissent dans Réglages, un builtin UI-designer est ajouté, et l'état de création est distinct.",
      "Oriente un tour en cours avec Alt+Entrée et développe les fichiers texte collés dans le compositeur pour les modifier.",
      "Refonte de la création de projet : espaces de travail multi-dossiers, mémoire du projet et éditeur visuel de mémoire.",
      "Installe les dépendances et skills déclarées des paquets pi importés derrière une frontière de sécurité de l'hôte.",
      "Ajoute des pastilles prédéfinies pour la fenêtre de contexte et la sortie maximale, affiche les plages de lignes Read sur les pastilles d'outils et conserve le contexte récupérable après une compaction échouée.",
    ],
  },
  {
    "version": "0.14.6",
    "date": "2026-09-10",
    "highlights": [
      "Avertit lorsque cette version est plus ancienne que vos données locales ou que la version Intel tourne sur Apple Silicon, au lieu d'échouer en silence.",
      "Ajoute un plan de contrôle MCP local du bureau ; les plugins vérifiés ne pilotent le bureau qu'après un consentement natif.",
      "Ajoute des modèles prédéfinis de sous-agents, un sélecteur de modèles limité au fournisseur et le niveau de réflexion effectif sur les cartes de délégation.",
      "Attribue des alias aux modèles configurés, copie les identifiants de modèle et privilégie l'API propre au modèle sur le style du fournisseur.",
      "Remplace la correspondance textuelle d'Edit par des opérations ancrées aux lignes, avec des conseils de récupération propres à chaque erreur.",
      "Réessaie les fournisseurs jusqu'à dix fois avec un compte à rebours visible et reprend les tours autonomes de simple progression.",
      "Refonte de l'installateur macOS, ajout d'un exe portable Windows et d'un paquet RPM Linux, et retour des icônes de barre et de dock GNOME.",
      "Copie les identifiants de conversation et ouvre les dossiers de session depuis la barre latérale, avec des infobulles localisées sur les actions à icône seule.",
      "Affiche l'état du processus en direct et les intervalles calmes sur la ligne d'activité, et ajoute un bouton fixe de bascule du panneau de travail.",
      "Applique les règles d'exclusion de l'espace de travail, résout les liens symboliques orphelins et revérifie la sortie réseau des plugins à chaque redirection.",
      "Respecte les règles de contournement de proxy, conserve les glyphes à usage privé collés et charge les aperçus de fichiers sans bloquer l'éditeur.",
    ],
  },
  {
    "version": "0.14.5",
    "date": "2026-09-09",
    "highlights": [
      "Identifiez chaque DMG et ZIP macOS avec son architecture native arm64 ou x64."
    ]
  },
  {
    "version": "0.14.4",
    "date": "2026-09-09",
    "highlights": [
      "Ajoutez aux plugins des lectures par plage limitées pour les gros fichiers et des autorisations de fichiers liées à de vrais gestes de glisser-déposer.",
      "Rendez explicites l’activation de la signature et de la notarisation macOS et ajoutez des indications pour ouvrir les versions non signées de confiance."
    ]
  },
  {
    "version": "0.14.3",
    "date": "2026-09-09",
    "highlights": [
      "Identifiez clairement les téléchargements macOS Intel afin que l’architecture de l’installeur soit évidente."
    ]
  },
  {
    "version": "0.14.2",
    "date": "2026-09-08",
    "highlights": [
      "Ajoutez un inspecteur de consommation du contexte qui suit le modèle sélectionné et affiche des indications de compression.",
      "Améliorez la configuration des fournisseurs et des modèles avec une sélection recherchable, des actions groupées et des erreurs de récupération plus claires.",
      "Résumez automatiquement les titres de session et permettez d’utiliser des noms de projet persistants.",
      "Améliorez le panneau latéral des sous-agents avec l’état en direct, des bulles de tâches compactes, l’identité du modèle et la navigation vers la sortie la plus récente.",
      "Envoyez des notifications natives pour les demandes et validations interactives, sans placer les complétions ordinaires dans la boîte de réception.",
      "Ajoutez la localisation coréenne de l’interface et améliorez les réglages localisés, l’historique du presse-papiers et les liens sécurisés.",
    ]
  },
  {
    "version": "0.14.1",
    "date": "2026-09-08",
    "highlights": [
      "Faites hériter les sous-agents du modèle parent lorsqu’aucun modèle de délégation n’est configuré.",
      "Évitez que les identifiants du modèle parent répétés soient refusés à tort comme modèles de délégation indisponibles.",
    ]
  },
  {
    "version": "0.14.0",
    "date": "2026-09-08",
    "highlights": [
      "Configurez des proxys HTTP sortants par fournisseur, avec validation et gestion claire des identifiants SOCKS4 non pris en charge.",
      "Importez des profils de fournisseurs et des configurations de modèles depuis CC Switch et les stockages locaux des agents.",
      "Ajoutez des en-têtes personnalisés et des paramètres User-Agent par fournisseur, ainsi qu’un préréglage MiniMax et des erreurs de récupération de modèles plus claires.",
      "Joignez des fichiers depuis le sélecteur unifié, avec des copies dans le dossier temporaire de session et la prise en charge des images intégrées.",
      "Ajoutez les interfaces chinois traditionnel, allemand, espagnol et français, ainsi que des réglages d’apparence et de fournisseurs accessibles par recherche.",
      "Ajustez uniformément les tailles de lecture, la typographie et les icônes, et affichez le modèle du sous-agent sélectionné dans les cartes de délégation.",
    ]
  },
  {
    "version": "0.13.11",
    "date": "2026-09-07",
    "highlights": [
      "Laissez les plugins répertorier les modèles, lire le contexte de la session en cours et demander des achèvements appartenant à l'hôte sans recevoir d'informations d'identification."
    ]
  },
  {
    "version": "0.13.10",
    "date": "2026-09-07",
    "highlights": [
      "Confirmez avant de quitter (Cmd+Q, barre d'état ou menu) pour éviter toute perte accidentelle de données."
    ]
  },
  {
    "version": "0.13.9",
    "date": "2026-09-06",
    "highlights": [
      "Modification de la version pour l'infrastructure de publication."
    ]
  },
  {
    "version": "0.13.8",
    "date": "2026-09-06",
    "highlights": [
      "Recherchez et prévisualisez les fichiers de projet, y compris les images, puis ouvrez-les avec l'application par défaut à partir d'une page de visualisation dédiée.",
      "Exécutez le navigateur du panneau de travail en tant que plug-in fourni, avec la même isolation que les autres vues du plug-in.",
      "Conservez les puces du fichier @ après Entrée et pulsez la puce de mode pendant la planification.",
      "Ouvrez uniquement les liens http(s) et mailto à partir du chat, des plugins et des aperçus."
    ]
  },
  {
    "version": "0.13.7",
    "date": "2026-09-06",
    "highlights": [
      "Conservez les réponses AI terminées après le redémarrage, au lieu d'afficher uniquement les messages utilisateur.",
      "Laissez les sous-agents en arrière-plan fonctionner jusqu'à ce que vous les arrêtiez ou que le parent les arrête.",
      "Laissez l'agent choisir un délai d'expiration Bash allant jusqu'à six heures afin que les tâches longues ne soient pas supprimées au bout de 60 secondes."
    ]
  },
  {
    "version": "0.13.6",
    "date": "2026-09-06",
    "highlights": [
      "Conservez les messages utilisateur collés en fonction de leur contenu au lieu de les étendre sur le fil de discussion."
    ]
  },
  {
    "version": "0.13.5",
    "date": "2026-09-06",
    "highlights": [
      "Supprimez le courtier A2A et les outils de conversation peer-to-peer.",
      "Correction des tests d'exécution de l'agent qui ont échoué après la suppression d'A2A."
    ]
  },
  {
    "version": "0.13.4",
    "date": "2026-09-05",
    "highlights": [
      "Ajoutez le turc et un sélecteur de langue consultable dans Paramètres → Général.",
      "Faites du thème un sélecteur de type langage de recherche, y compris les thèmes de plug-in.",
      "Aplatissez la liste des services d'ajout de fournisseurs, ajoutez Xiaomi, Zhipu et Z.AI et rendez le service consultable.",
      "Signaler un problème depuis Paramètres → Infos avec la version et le système d'exploitation déjà renseignés.",
      "Gardez les conversations en streaming dans l'ordre chronologique lorsque la transcription en direct est fusionnée."
    ]
  },
  {
    "version": "0.13.3",
    "date": "2026-09-05",
    "highlights": [
      "Ouvrez immédiatement une nouvelle tâche vers une destination vide, sans conserver la transcription précédente à l'écran.",
      "Traitez une fenêtre de lecture remplie comme complète et conservez la puce tronquée pour les coupes réelles.",
      "Conservez des tours de conversation ultérieurs lors du changement de variantes régénérées, au lieu de restaurer une archive obsolète."
    ]
  },
  {
    "version": "0.13.2",
    "date": "2026-09-05",
    "highlights": [
      "Conservez les brouillons du compositeur non envoyés, y compris les fragments de fichiers, lorsque l'entrée est remontée ou que la fenêtre est masquée.",
      "Démarrez de nouvelles sessions au niveau de réflexion par défaut de la liaison de modèle au lieu de toujours utiliser le plus fort.",
      "Gardez les exécutions de sous-agents développées défilées jusqu'à la dernière sortie, avec un contrôle de passage à la dernière version après avoir fait défiler vers le haut.",
      "Gardez le menu du niveau de réflexion disponible lorsque vous épinglez un niveau pendant qu'un tour est en cours.",
      "Gardez les champs du fournisseur d'ajout entièrement visibles et ciblés dans une fenêtre étroite.",
      "Faites correspondre le splash de démarrage de macOS avec la vitre de la barre latérale afin que la fenêtre ne fasse plus clignoter un panneau opaque."
    ]
  },
  {
    "version": "0.13.1",
    "date": "2026-09-05",
    "highlights": [
      "Insérez des puces de fixation atomiques sur la ligne de saisie du compositeur, avec une hauteur par défaut de trois lignes.",
      "Checkpoint diffuse les réponses afin qu'elles survivent à l'arrêt, à la perte du side-car et à l'arrêt sans réécrire la transcription.",
      "Masquer les réussites dans la boîte de réception de notification.",
      "Supprimez les bordures et les séparateurs d'entrée et affichez les barres de défilement uniquement au survol ou pendant le défilement.",
      "Jouez des mascottes GIF claires et sombres sur l'écran d'accueil vide."
    ]
  },
  {
    "version": "0.13.0",
    "date": "2026-09-04",
    "highlights": [
      "Ajoutez une carte de survol enrichie sur les lignes de session de la barre latérale indiquant l'espace de travail, la branche et l'heure de mise à jour.",
      "Basculez la barre latérale de macOS vers le matériau vibrant sous la fenêtre pour une profondeur de verre plus profonde.",
      "Supprimez la couture du dock de la barre latérale macOS pour un bord en verre sans bordure.",
      "Jouez à des mascottes agitant huit images spécifiques à un thème sur l'écran d'accueil vide.",
      "Correction d'un crash de la barre latérale lors du premier rendu provoqué par une variable référencée vers l'avant."
    ]
  },
  {
    "version": "0.12.4",
    "date": "2026-09-04",
    "highlights": [
      "Conservez le panneau de travail de droite à l'intérieur de la fenêtre de l'application pour que MainChat se redistribue comme la barre latérale gauche.",
      "Redimensionnez le panneau de travail à partir de son séparateur interne avec des commandes de pointeur ou de clavier tout en préservant les limites de la fenêtre.",
      "Déduplication des lectures de transcription paginées pendant le changement de session pour une navigation plus fluide.",
      "Ajoutez un traitement de surface natif de la barre latérale macOS sans modifier le comportement de mise en page de la barre latérale."
    ]
  },
  {
    "version": "0.12.3",
    "date": "2026-09-03",
    "highlights": [
      "Afficher l'utilisation du contexte par rapport à la fenêtre contextuelle publiée du modèle sélectionné.",
      "Maintenez les limites de contexte spécifiques au modèle cohérentes entre les paramètres du fournisseur, Composer et le runtime.",
      "Maintenez le guidage contextuel du Composer stable lors du changement de modèle et pendant les tours actifs."
    ]
  },
  {
    "version": "0.12.2",
    "date": "2026-09-03",
    "highlights": [
      "Correction de la ligne de message utilisateur apparaissant avant la fin de l'aller-retour de l'hôte.",
      "Effacez le brouillon d'invite avant de l'envoyer pour éviter tout contenu obsolète.",
      "Réglez les longues transcriptions sous un voile squelette pour un rendu plus fluide."
    ]
  },
  {
    "version": "0.12.1",
    "date": "2026-09-03",
    "highlights": [
      "Gardez les modèles activés pour la délégation de sous-agents disponibles après avoir enregistré les paramètres du fournisseur et redémarré l'application.",
      "Gardez les réponses en direct visibles lors de la réouverture des sessions."
    ]
  },
  {
    "version": "0.12.0",
    "date": "2026-09-02",
    "highlights": [
      "Coordonnez les sous-agents simultanés via le protocole Agent2Agent (A2A) : découvrez les homologues en cours d'exécution en tant que cartes d'agent, échangez des tâches durables et des messages saisis, et diffusez les mises à jour des tâches, en remplaçant la précédente messagerie des homologues en cours de processus."
    ]
  },
  {
    "version": "0.11.4",
    "date": "2026-09-01",
    "highlights": [
      "Publiez les programmes d'installation natifs macOS Intel DMG et ZIP parallèlement aux versions Apple Silicon.",
      "Gardez les flux de mise à jour macOS unifiés sur les deux architectures natives."
    ]
  },
  {
    "version": "0.11.3",
    "date": "2026-08-31",
    "highlights": [
      "Attribuez à chaque sous-agent son propre modèle à partir d'un catalogue de délégation ou laissez-le hériter du choix de la conversation parent.",
      "Laissez les sous-agents simultanés s'envoyer des messages grâce à des messages d'homologues filtrés par sujets et par thread.",
      "Organisez des tables rondes structurées où plusieurs sous-agents débattent d'un sujet à travers les tours et résument les résultats.",
      "Gardez les contrôles de configuration du modèle (case à cocher de délégation, section de modèle personnalisée et tailles de police) harmonisés entre les panneaux.",
      "Remplacez le texte de l'astuce de délégation par une info-bulle d'icône plus propre."
    ]
  },
  {
    "version": "0.11.2",
    "date": "2026-08-31",
    "highlights": [
      "Basculez entre les conversations récentes sans que la zone de discussion ne clignote : chacune conserve son propre volet et réapparaît exactement comme vous l'avez laissé, position de défilement incluse.",
      "Revenez à une conversation dans laquelle vous aviez fait défiler vers le haut et revenez à cet endroit, alors qu'une session ouverte pour la première fois démarre toujours à son tour le plus récent.",
      "Continuez à lire la conversation en cours pendant qu'une nouvelle se charge, au lieu de regarder la transcription s'assombrir.",
      "Réessayez une invite modifiée même si vous avez laissé le texte inchangé.",
      "Continuez à travailler sur la tâche en cours après un compactage automatique du contexte, au lieu que l'agent ne récupère une demande plus ancienne."
    ]
  },
  {
    "version": "0.11.0",
    "date": "2026-08-30",
    "highlights": [
      "Configurez un fournisseur sous une forme basée sur la découverte qui demande au service d'IA ses propres modèles avant de revenir au catalogue groupé.",
      "Choisissez un modèle dans une liste consultable qui affiche les badges de capacité et la taille du contexte, provenant du catalogue models.dev.",
      "Remplacez les capacités de pièce jointe et le niveau de réflexion par défaut par liaison de modèle, et affichez uniquement les niveaux de réflexion publiés par un modèle.",
      "Lisez une délégation de sous-agent isolée comme sa propre carte avec des lignes de cycle de vie et faites défiler une exécution de délégué étendue au lieu d'étirer la transcription.",
      "Gardez le plan de la conversation accessible pendant le chargement de l'historique et voyez un squelette au lieu d'une liste vide pendant le chargement des sessions.",
      "Collez un gros bloc de texte dans le compositeur et faites-le se répandre dans un fichier de session, en gardant la saisie en dehors du chemin de redistribution.",
      "Conservez une fenêtre là où vous l'avez déposée lorsque vous faites glisser sur les écrans et conservez la bande de la barre de titre réservée sur les pages de destination macOS.",
      "Perdez moins de tours à cause des appels de fichiers et d'outils de recherche rejetés, et à un délai d'expiration de commande donné en millisecondes."
    ]
  },
  {
    "version": "0.10.9",
    "date": "2026-08-28",
    "highlights": [
      "Gérez les compétences, les sous-agents et les serveurs MCP à partir d'un seul atelier de fonctionnalités dans Paramètres, avec des filtres de niveau, une recherche et une suppression confirmée.",
      "Gardez l'atelier de capacités et la bande supérieure des paramètres lisibles dans les deux thèmes, avec une barre d'outils correctement dimensionnée et des contrôles d'état vides.",
      "Gardez les longues conversations réactives tout en faisant défiler, en changeant de session et en survolant la mini-carte, sans que la transcription ne se mette en place.",
      "Chargez chaque ligne de transcription écrite par des versions plus anciennes au lieu d'afficher une session passée comme vide.",
      "Coupez la transcription au niveau du message que vous avez choisi lors de la régénération ou du renvoi d'une modification, et répertoriez toujours une session forkée dans la barre latérale.",
      "Jugez l'activité des sous-agents en fonction de n'importe quelle réponse, limitez les tours de chaque sous-agent intégré et signalez une attente expirée comme étant toujours en cours au lieu d'avoir échoué.",
      "Réessayez un échec transitoire du fournisseur jusqu'à quatre fois avec 1/2/4/8 s d'attente sur un budget partagé par tour, et signalez la tentative réelle à mi-parcours."
    ]
  },
  {
    "version": "0.10.8",
    "date": "2026-08-26",
    "highlights": [
      "Gardez les contrôles de fenêtre natifs de Windows isolés des actions du panneau dans l'ensemble du shell sans cadre.",
      "Offrez aux chats temporaires des espaces de travail isolés afin que leurs fichiers restent séparés du travail du projet.",
      "Restaurez l'amélioration de l'invite dans le lanceur de commandes avec une icône de modèle de bot plus claire.",
      "Révélez les barres de défilement de la barre latérale en survol tout en les gardant silencieuses au repos."
    ]
  },
  {
    "version": "0.10.7",
    "date": "2026-08-25",
    "highlights": [
      "Conservez les commandes d'envoi et d'arrêt du Composer dans un emplacement stable afin que les brouillons et les virages en cours restent alignés.",
      "Conservez l'amélioration des invites disponible à partir du lanceur de commandes sans icône de barre d'outils autonome.",
      "Rendre les barres de défilement latérales plus silencieuses au repos tout en les gardant visibles pendant la navigation."
    ]
  },
  {
    "version": "0.10.6",
    "date": "2026-08-25",
    "highlights": [
      "Afficher les capacités de réflexion pour le modèle exact sélectionné dans Composer, y compris avant la création d'une nouvelle session.",
      "Démarrez de nouvelles sessions au niveau publié le plus fort du modèle de raisonnement sélectionné."
    ]
  },
  {
    "version": "0.10.5",
    "date": "2026-08-25",
    "highlights": [
      "Gardez les contrôles de fenêtre Windows isolés des actions du panneau dans le shell sans cadre.",
      "Ouvrez les dossiers et fichiers de projet Windows de manière fiable, y compris les chemins avec le préfixe de longueur étendue.",
      "Modifiez les fichiers CRLF sans modifier leur style de fin de ligne d'origine."
    ]
  },
  {
    "version": "0.10.4",
    "date": "2026-08-25",
    "highlights": [
      "Afficher uniquement les modèles de fournisseur configurés dans le sélecteur de conversation, tout en gardant les modèles enregistrés disponibles lorsque la découverte n'est pas disponible.",
      "Gardez la bande de contrôle de la fenêtre sans cadre opaque afin que le contenu de la page ne s'affiche jamais via les contrôles natifs.",
      "Maintenez la largeur de la discussion stable lorsque le panneau de travail est ouvert et restaurez les limites de la fenêtre de discussion uniquement après son effondrement."
    ]
  },
  {
    "version": "0.10.3",
    "date": "2026-08-25",
    "highlights": [
      "Améliorez l'amélioration des invites ponctuelles afin de conserver intactes les références de brouillon et de fichier actuelles.",
      "Gardez les actions d'envoi et d'arrêt du compositeur alignées sur le brouillon visible et la session en cours.",
      "Préservez les métadonnées de délégation en arrière-plan pendant les tours de TaskWait et les rechargements du moteur de rendu.",
      "Conservez l'historique et la transcription des sessions forked disponibles immédiatement après le branchement."
    ]
  },
  {
    "version": "0.10.2",
    "date": "2026-08-24",
    "highlights": [
      "Gardez le contenu du chat et le compositeur confortablement centrés lorsque la barre latérale est réduite.",
      "Préparez des pièces jointes volumineuses sans charger l'intégralité du fichier en mémoire, y compris lors de la relecture de l'historique."
    ]
  },
  {
    "version": "0.10.1",
    "date": "2026-08-24",
    "highlights": [
      "Mettez en file d'attente les invites envoyées lorsqu'une exécution est active et diffusez-les dans l'ordre sans perdre le brouillon en cours.",
      "Sous-agents d'arrière-plan liés avec des délais d'inactivité et de durée totale et affichés lorsqu'un délégué expire.",
      "Chargez de longs historiques de sessions dans des pages délimitées et récupérez les messages précédents au fur et à mesure que vous faites défiler vers le haut."
    ]
  },
  {
    "version": "0.10.0",
    "date": "2026-08-21",
    "highlights": [
      "Configurez plusieurs modèles par fournisseur et basculez entre eux directement depuis le compositeur.",
      "Gérez les capacités des agents dans un studio de paramètres repensé avec des blocs de portée et des menus plus clairs.",
      "Exposez l'historique du presse-papiers de l'hôte aux plugins en tant que nouvelle fonctionnalité.",
      "Gardez les sessions vides durables afin qu'elles puissent être affichées et réutilisées après la relance.",
      "Rendre le sélecteur de modèles plus facile à utiliser avec une hiérarchie de fournisseurs plus claire et un défilement régulier.",
      "Indiquez toujours le nombre total de lignes dans les résultats de lecture afin que les fichiers volumineux puissent être paginés de manière fiable.",
      "Récupérez les flux à débit limité de manière plus fiable lors des tentatives.",
      "Révélez les fichiers sélectionnés dans le gestionnaire de fichiers lorsque vous les ouvrez à partir du panneau Fichiers."
    ]
  },
  {
    "version": "0.9.1",
    "date": "2026-08-20",
    "highlights": [
      "Faites en sorte que les icônes de projet épinglées soient distinctes afin qu'elles soient plus faciles à reconnaître dans la barre latérale.",
      "Empêcher l'activité du sous-agent de rester bloquée en cours d'exécution une fois qu'elle est terminée.",
      "Alignez plus étroitement les pages et les panneaux du plugin avec le reste du chrome de l'application.",
      "Réduisez la saisie et la latence d'envoi dans le compositeur.",
      "Faites défiler les longues transcriptions plus facilement et évitez les flashs lorsque vous changez de session.",
      "Restaurez la ligne de support de la maison vide et la disposition du compositeur alignée en bas."
    ]
  },
  {
    "version": "0.9.0",
    "date": "2026-08-20",
    "highlights": [
      "Parcourez les fichiers de projet dans le panneau Fichiers fourni et ouvrez-les avec l'application par défaut du système d'exploitation.",
      "Ajoutez des vues isolées fournies par le plugin au panneau de travail et gardez visibles la provenance du marché et le statut de la version retirée.",
      "Supprimez le terminal interactif intégré tout en conservant la sortie Bash dans la conversation et les shells interactifs dans le terminal externe.",
      "Limites de taux de tentatives du fournisseur en place sans messages d'assistant en double, puis proposez Continuer lorsque le budget de nouvelle tentative est épuisé.",
      "Utilisez un résumé contextuel compact pour voir d'un seul coup d'œil l'utilisation du modèle, des outils, du cache et du compactage.",
      "Enseignez les cinq commandes principales de la session via des astuces de commandes slash localisées dans le compositeur.",
      "Gardez les compositeurs de la maison et des conversations alignés tandis que leurs conseils de bienvenue et de commande tournent en douceur."
    ]
  },
  {
    "version": "0.8.1",
    "date": "2026-08-19",
    "highlights": [
      "Connectez-vous à plusieurs comptes de fournisseurs et choisissez le compte utilisé pour chaque fournisseur.",
      "Utilisez les capacités de chaque modèle pour décider quand les pièces jointes d'images sont prises en charge.",
      "Choisissez l'effort de raisonnement directement auprès du compositeur pour les modèles qui l'exposent.",
      "Conservez une instance PI-Desktop par répertoire de données pour éviter les sessions conflictuelles.",
      "Organisez les paramètres en groupes plus clairs et simplifiez la gestion des comptes des fournisseurs.",
      "Gardez les sous-agents intégrés alignés sur le mode d'autorisation de la conversation parent."
    ]
  },
  {
    "version": "0.8.0",
    "date": "2026-08-17",
    "highlights": [
      "Déléguez les sous-agents d'arrière-plan et attendez leurs résultats sans bloquer la conversation.",
      "Augmentez le nombre maximum de sous-agents en cours d'exécution à 10 et appliquez la portée d'autorisation de chaque agent au travail délégué.",
      "Ajoutez des sous-agents explorateur et fixateur intégrés pour les tâches courantes en arrière-plan.",
      "Demandez une fois si la fermeture de la fenêtre doit être réduite au plateau ou quitter, puis rappelez-vous le choix.",
      "Laissez les panneaux de plugins suivre la langue et le mode couleur de l'application.",
      "Réessayez les erreurs de limite de débit à mi-parcours dans le même tour au lieu d'arrêter la réponse.",
      "Récupérez les exécutions du plan approuvées après une interruption du side-car.",
      "Empêchez les avis d'accident de side-car de briser une vitre déjà disparue."
    ]
  },
  {
    "version": "0.7.0",
    "date": "2026-08-15",
    "highlights": [
      "Restreindre l'accès aux fichiers du plugin à la portée de fichier déclarée de chaque plugin et envoyer les fichiers supprimés à la corbeille pour une récupération facile.",
      "Afficher la portée du fichier déclaré de chaque plugin à côté de ses autorisations.",
      "Confinez les requêtes réseau des plugins à la liste autorisée de domaine déclarée de chaque plugin.",
      "Transférez les canaux inconnus du panneau de plug-in vers le plug-in afin que des intégrations plus approfondies continuent de fonctionner.",
      "Empêche la réduction de la barre latérale de scintiller lorsqu'elle est activée.",
      "Ancrez les modifications de l'agent sur une ligne afin qu'une modification interrompue soit récupérée correctement au lieu de terminer le tour en silence.",
      "Harmonisez la hiérarchie typographique des cartes pour une interface plus cohérente.",
      "Mettez à niveau le shell du bureau et le runtime de l'agent vers les dernières versions d'Electron et de pi."
    ]
  },
  {
    "version": "0.6.0",
    "date": "2026-08-14",
    "highlights": [
      "Ouvrez l'inspecteur d'utilisation du contexte en cliquant pour voir les statistiques des jetons et du cache.",
      "Basculez la visibilité du panneau de travail avec un nouveau raccourci clavier.",
      "Conservez les brouillons de nouvelles tâches hors de l'historique jusqu'à l'envoi du premier message.",
      "Ajoutez un sélecteur de polices global personnalisé avec des polices OFL groupées pour une typographie personnalisée.",
      "Mémorisez les plugins récemment utilisés dans le lanceur pour un accès plus rapide.",
      "Ajoutez le chemin de la session de copie au menu contextuel pour le mode développeur.",
      "Correction des problèmes d'écrêtage du sélecteur de polices et de réinitialisation du système par défaut.",
      "Conservez macOS PI-Desktop dans le Dock et Cmd+Tab après la fermeture de la fenêtre.",
      "Gardez la transcription du chat épinglée lorsque le compositeur s'effondre après l'envoi.",
      "Donnez au panneau de travail un véritable état vide avec des conseils plus clairs."
    ]
  },
  {
    "version": "0.5.11",
    "date": "2026-08-13",
    "highlights": [
      "Ajoutez une disponibilité hors ligne et une actualisation des métadonnées pour le marché des plugins.",
      "Mettez en cache les brouillons du compositeur par conversation pour une récupération de session plus rapide.",
      "Localisez les titres des panneaux du plugin et adaptez le chrome de la fenêtre du panneau.",
      "Correction de la couleur des touches de la mascotte sur les surfaces sombres.",
      "Réduisez la latence des raccourcis du lanceur macOS pour des interactions plus rapides."
    ]
  },
  {
    "version": "0.5.10",
    "date": "2026-08-13",
    "highlights": [
      "Affinez le chrome de la fenêtre du panneau du plugin et les zones de sécurité afin que le contenu du plugin reste à l'écart des contrôles natifs.",
      "Améliorez la hiérarchie des pages Plugins et réduisez la copie de présentation pour un flux de travail d'extension plus clair.",
      "Utilisez l'icône de modèle de barre d'état macOS correcte pour une apparence plus nette de la barre de menus."
    ]
  },
  {
    "version": "0.5.9",
    "date": "2026-08-13",
    "highlights": [
      "Faites en sorte que le mode Objectif utilise la gestion automatique des autorisations pour un flux de travail plus cohérent.",
      "Préchauffez le lanceur global de plugins pour qu'il s'ouvre plus rapidement, y compris lorsqu'une autre application est ciblée.",
      "Donnez aux panneaux de plugins un chrome de fenêtre natif avec des contrôles fiables de réduction, d'agrandissement et de fermeture.",
      "Actualisez le site de documentation bilingue avec des guides et spécifications complets en anglais et en chinois simplifié."
    ]
  },
  {
    "version": "0.5.8",
    "date": "2026-08-12",
    "highlights": [
      "Restaurez le lanceur global de plug-in Windows Alt+Space, y compris lorsqu'une autre application est ciblée.",
      "Gardez PI-Desktop disponible dans la barre d'état système lorsqu'il est réduit sur macOS, Windows et Linux.",
      "Améliorez la lisibilité du menu de sélection natif dans les thèmes clairs et sombres."
    ]
  },
  {
    "version": "0.5.7",
    "date": "2026-08-12",
    "highlights": [
      "Ajoutez des questions Asktool avec des réponses personnalisées à sélection unique, à sélection multiple, des flux de saut et de refus.",
      "Gardez visible la progression de plusieurs questions avec des indicateurs de réponses, de réponses sans réponse et de sauts.",
      "Placez les questions interactives dans la même surface d'approbation du compositeur que les approbations du plan et des objectifs.",
      "Simplifiez les cartes d'approbation et mémorisez le mode d'approbation sélectionné pour la prochaine demande."
    ]
  },
  {
    "version": "0.5.6",
    "date": "2026-08-11",
    "highlights": [
      "Ouvrez les plugins installés à partir d'un lanceur de clavier global sans quitter l'espace de travail actuel.",
      "Réduisez les informations détaillées sur la réflexion, les outils et les sous-agents pour que les longues conversations restent lisibles.",
      "Gardez la configuration des tâches disponible pendant les tours actifs et affichez les statistiques de débit après l'arrêt.",
      "Affinez la hiérarchie des coins dans l'interface pour un regroupement visuel plus clair."
    ]
  },
  {
    "version": "0.5.5",
    "date": "2026-08-11",
    "highlights": [
      "Visualisez les sous-agents parallèles et leurs relations entre les tâches directement dans la conversation.",
      "Gardez les références de fichiers collées compactes et restaurez leurs puces après l'arrêt d'un tour.",
      "Conserver les contrôles de mode disponibles lors de la création de la session et la transcription épinglée après l'envoi.",
      "Récupérez plus facilement lorsque les outils natifs reçoivent un chemin de fichier incorrect.",
      "Améliorez les actions du pied de page de la barre latérale et les liens intégrés dans les messages des utilisateurs."
    ]
  },
  {
    "version": "0.5.4",
    "date": "2026-08-08",
    "highlights": [
      "Affinez la mascotte de la maison vide avec des changements de pose au repos plus lents et une lecture continue en survol."
    ]
  },
  {
    "version": "0.5.0",
    "date": "2026-08-07",
    "highlights": [
      "Exécutez des sous-agents limités derrière un outil de tâches, avec des agents définis par l'utilisateur, des modèles épinglés, une attribution et une persistance de session.",
      "Gérez les sous-agents des extensions avec des recharges de registre et un statut de lecture seule plus clair.",
      "Préparez et installez des points de contrôle contextuels pendant les temps d'inactivité tout en préservant l'historique des transcriptions et en affichant les lignes de compactage et les avertissements.",
      "Ajoutez le mode Objectif comme deuxième mode de contrat et conservez les références de fichiers collées via les commandes de mode.",
      "Restaurez les sous-agents et les panneaux sauvegardés par l'hôte lorsque l'hôte se reconnecte, avec des diagnostics de démontage de routine plus silencieux.",
      "Polissez les surfaces du panneau de travail et des extensions avec des métadonnées, des commandes et un contraste de thème sombre plus clairs."
    ]
  },
  {
    "version": "0.4.3",
    "date": "2026-08-05",
    "highlights": [
      "Complétez le flux de travail du plan Agent uniquement avec des points de contrôle Markdown durables, une approbation et une exécution en file d'attente.",
      "Ajoutez des serveurs MCP et des compétences à l'échelle du projet avec un contrôle de portée d'extensions.",
      "Renforcez les autorisations de chemin externe et la portée de la recherche native dans les espaces de travail.",
      "Fermez les surfaces d'approbation du plan après que les commandes de résolution et de mode ont commuté la session active.",
      "Les longues conversations se compactent automatiquement : la transcription conserve chaque message, marque l'endroit où chaque compactage a eu lieu et vous avertit afin que vous puissiez décider de démarrer ou non une nouvelle session."
    ]
  },
  {
    "version": "0.4.2",
    "date": "2026-08-03",
    "highlights": [
      "Afficher le taux de réussite du cache contextuel dans l'en-tête de la transcription du chat pour une meilleure transparence."
    ]
  },
  {
    "version": "0.4.1",
    "date": "2026-08-02",
    "highlights": [
      "Mettez à jour les versions de GitHub et mettez à jour automatiquement les liens vers le référentiel canonique PI-Desktop.",
      "Actualisez la documentation du projet, du plug-in et de la version pour utiliser le nom du référentiel PI-Desktop."
    ]
  },
  {
    "version": "0.4.0",
    "date": "2026-08-01",
    "highlights": [
      "Les plugins peuvent désormais apporter des compétences, des thèmes, des serveurs MCP, des services résidents et un bus de messages inter-plugin.",
      "Le SDK du plugin déclare tous les nouveaux types de fonctionnalités afin que les auteurs puissent les activer à partir du manifeste.",
      "Le noyau de l'hôte valide les contributions aux capacités et dérive automatiquement les autorisations par plugin.",
      "L'invite système de l'agent inclut désormais les compétences déclarées par le plugin pour les conversations prenant en charge les outils.",
      "Page des plugins repensée avec un sélecteur de modèles, un rechargement à chaud lors de la sauvegarde et des outils de création.",
      "La création d'un plugin à partir d'un modèle ouvre désormais le dossier échafaudé en tant que projet.",
      "Menu d'en-tête du panneau de travail unifié avec des commandes plus claires et des actions contextuelles.",
      "Styles divisés en partiels par surface ; CSS en double et mort supprimé."
    ]
  },
  {
    "version": "0.3.0",
    "date": "2026-07-31",
    "highlights": [
      "L'archive du projet Paramètres affiche désormais les sections groupées (Épinglé/Tout/Archivé) avec le nombre par section, la recherche en direct et les contrôles de tri.",
      "La largeur du quai du panneau de travail est plus étroite pour de meilleures proportions de disposition.",
      "Correction du style du commutateur sur la piste dans le thème clair."
    ]
  },
  {
    "version": "0.2.11",
    "date": "2026-07-31",
    "highlights": [
      "La recherche globale trouve désormais les discussions, les pages, les paramètres et les commandes intégrées ou de plug-in en un seul endroit.",
      "Les contrôles d'apparence utilisent désormais des cartes d'aperçu de thème et de langue, avec une langue automatique suivant correctement les paramètres régionaux du système d'exploitation.",
      "Les paramètres comportent désormais des sections dédiées à l'IA et aux raccourcis pour une navigation plus claire.",
      "L'agent charge désormais les instructions du projet AGENTS.md/CLAUDE.md en couches, avec des éditeurs pour AGENTS.md globaux et du projet.",
      "L'archive du projet recherche désormais les titres de session et affiche l'activité la plus récente en premier, le nombre de sessions, les horodatages et l'historique extensible.",
      "Correction d'un échec de démarrage du bureau causé par la régression de préchargement en bac à sable.",
      "Réduisez d'environ 55 % l'empreinte des applications décompressées macOS auditées tout en conservant la coloration syntaxique hors ligne et la prise en charge native des terminaux."
    ]
  },
  {
    "version": "0.2.10",
    "date": "2026-07-30",
    "highlights": [
      "Ajoutez une barre supérieure de conversation de style Codex/WorkBuddy avec des commandes améliorées.",
      "Actualisez la transcription du chat et le style de prose markdown pour une meilleure lisibilité.",
      "Unifiez l'en-tête du panneau de travail avec le menu contextuel et animez le réduction de la barre latérale.",
      "Combinez les lanceurs d'outils en une seule liste déroulante pour une interface plus propre.",
      "Ancrez le panneau de travail à l'intérieur d'une fenêtre fixe au lieu de l'agrandir.",
      "Améliorer les contrôles de la barre supérieure : bascule de déduplication, protection des contrôles, alignement macOS."
    ]
  },
  {
    "version": "0.2.8",
    "date": "2026-07-29",
    "highlights": [
      "Les invites et paramètres de mise à jour ouvrent désormais les notes de version localisées complètes.",
      "Les animations d'expansion et de réduction du panneau de travail sont plus fluides.",
      "Les longues conversations compactent de manière plus fiable les lots de résultats d'outils surdimensionnés."
    ]
  },
  {
    "version": "0.2.7",
    "date": "2026-07-28",
    "highlights": [
      "Les réponses Markdown peuvent restituer les images, l'audio et la vidéo en ligne.",
      "Les images distantes s'affichent avec une politique de sécurité du contenu mise à jour.",
      "Le balisage des médias est nettoyé afin que seules les balises sûres soient autorisées."
    ]
  },
  {
    "version": "0.2.6",
    "date": "2026-07-28",
    "highlights": [
      "Les points de contrôle contextuels aux limites de virage compactent les longues discussions sans masquer l'historique.",
      "Changement de conversation plus fluide avec des transcriptions mises en cache et un cadre stable.",
      "Les outils ancrés conservent une largeur fixe afin que le chat reste lisible à côté du panneau de travail.",
      "Le menu Projet peut ouvrir le dossier dans votre gestionnaire de fichiers système.",
      "Les lignes d'invite du compositeur n'affichent plus d'icône de marque principale."
    ]
  },
  {
    "version": "0.2.5",
    "date": "2026-07-28",
    "highlights": [
      "Navigation dans le panneau de travail repensée avec un rail d'outils plus clair.",
      "Le redimensionnement des fenêtres s'effectue en fonction des panneaux, de sorte que la disposition reste prévisible.",
      "Les rendus en streaming sont isolés pour une interaction plus vive.",
      "Les nouvelles séances de raisonnement utilisent par défaut la réflexion maximale lorsqu'elles sont disponibles.",
      "La transcription reste épinglée au dernier message après son envoi."
    ]
  },
  {
    "version": "0.2.4",
    "date": "2026-07-28",
    "highlights": [
      "Les puces Composer gardent les descendeurs entièrement visibles.",
      "Pi-ai mis à jour pour les nouveaux modèles Claude, y compris le support Opus 5."
    ]
  },
  {
    "version": "0.2.3",
    "date": "2026-07-28",
    "highlights": [
      "Copie du shell réécrite dans un langage utilisateur simple dans tous les paramètres régionaux.",
      "Sélection, étiquettes CJK et polissage du mouvement de survol.",
      "Surfaces lumineuses du panneau de travail et des paramètres raffinées.",
      "Les installations préliminaires découvrent désormais les nouvelles versions stables de GitHub."
    ]
  },
  {
    "version": "0.2.2",
    "date": "2026-07-27",
    "highlights": [
      "Marché de plugins avec catalogue à distance officiel et volets de détails.",
      "Panneaux de plugins isolés et API fermées à haut risque.",
      "Cliquez avec le bouton droit sur les barres d'outils de section pour créer des projets ou des sessions.",
      "Splash de démarrage, mouvement plus fluide et polissage i18n.",
      "La navigation supérieure du panneau de travail prend en charge le clic droit pour ouvrir les outils."
    ]
  },
  {
    "version": "0.2.1",
    "date": "2026-07-27",
    "highlights": [
      "Les outils du panneau de travail sont conservés par conversation.",
      "L'entrée de révision est limitée à la session qui a effectué les modifications."
    ]
  },
  {
    "version": "0.2.0",
    "date": "2026-07-27",
    "highlights": [
      "La barre latérale sépare les projets et les sessions avec un statut de tâche plus clair.",
      "Forkez ou modifiez les réponses de l'assistant ; barres d'outils de message composées uniquement d'icônes.",
      "Entrée de révision de l'espace de travail après des modifications de fichier réussies.",
      "Mappages de raccourcis clavier et mode développeur pour DevTools.",
      "Le catalogue de modèles pi est l'autorité pour les modèles de fournisseurs.",
      "Le contrôle de réflexion se trouve à côté du mode dans le compositeur."
    ]
  },
  {
    "version": "0.1.1",
    "date": "2026-07-26",
    "highlights": [
      "Première version publique : premier client de bureau local d'agent de codage d'IA.",
      "Modes Chat et Agent avec streaming, niveaux de réflexion et gestion des modèles.",
      "Outils d'espace de travail avec contrôle des autorisations, terminal, navigateur et révision git.",
      "Noyau de l'hôte Rust pour le stockage, les secrets, les sessions et les notifications.",
      "Fondation du plugin et double interface utilisateur anglais/简体中文.",
      "Vérifications des mises à jour par rapport aux versions de GitHub (dans l'application si elles sont prises en charge)."
    ]
  }
];
