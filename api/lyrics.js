const axios = require('axios');
const { fetchLyricsAny, httpGet, looseMatchSong, primaryArtist, cleanQueryText } = require('../lib/lyrics-sources');

const GENIUS_ACCESS_TOKEN = process.env.GENIUS_ACCESS_TOKEN;

// Genius bloque le scraping de ses pages (403), mais propose un widget
// d'intégration officiel (embed_content) : il se charge dans le navigateur
// du visiteur, pas depuis notre serveur, donc il passe leur protection
// anti-bot sans contourner quoi que ce soit — c'est fait pour être embarqué.
// Renvoie aussi le marquage "instrumental" de Genius, quand il existe.
async function fetchGeniusSong(songId) {
  if (!songId || !GENIUS_ACCESS_TOKEN) return {};

  try {
    const res = await axios.get(`https://api.genius.com/songs/${songId}`, {
      headers: { Authorization: `Bearer ${GENIUS_ACCESS_TOKEN}` },
      timeout: 6000,
    });
    const song = (res.data && res.data.response && res.data.response.song) || {};
    return { embedHtml: song.embed_content || null, instrumental: song.instrumental === true };
  } catch (err) {
    return {};
  }
}

// Le même morceau tel que Genius l'écrit, avec son id et sa page. Le suivi
// Spotify passe le titre et l'artiste de Spotify ; la recherche du site,
// ceux de Genius. Quand le premier ne mène pas à une version synchronisée,
// on essaie le second, pour que les deux chemins trouvent la même chose ; et
// si aucune source n'a le texte, son id donne le widget Genius.
async function findGeniusTwin(artist, title) {
  if (!GENIUS_ACCESS_TOKEN) return null;
  try {
    const res = await httpGet('https://api.genius.com/search', {
      params: { q: `${primaryArtist(artist) || artist} ${cleanQueryText(title) || title}` },
      headers: { Authorization: `Bearer ${GENIUS_ACCESS_TOKEN}` },
      timeout: 6000,
    }, null, 'Genius');
    const hits = (res.data.response.hits || []).map((h) => h.result).filter((s) => s && s.primary_artist);
    return hits
      .map((s) => ({ artist: s.primary_artist.name, title: s.title, id: s.id, url: s.url }))
      .find((s) => looseMatchSong(s, { artist, title })) || null;
  } catch (err) {
    return null;
  }
}

// Temps laissé aux sources de texte quand le widget Genius est en réserve.
const TEXT_BUDGET_MS = 5000;
const TIMED_OUT = Symbol('timeout');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = async (req, res) => {
  const { artist, title, url, id, sources } = req.query;
  // Durée du morceau qui joue sur Spotify (secondes) : aide à choisir la
  // bonne version synchronisée.
  const duration = Math.round(Number(req.query.duration)) || null;

  if (!artist || !title) {
    return res.status(400).json({ error: 'Paramètres "artist" et "title" requis.' });
  }

  const enabledKeys = sources ? sources.split(',').filter(Boolean) : null;

  // On récupère le texte via les sources activées (LRCLIB, lyrics.ovh, ...),
  // en essayant aussi des versions nettoyées du titre et de l'artiste : ceux
  // de Genius ont souvent un "bruit" (typographie, feat., remaster...) que
  // les bases de paroles n'ont pas.
  const ctx = {};
  const dur = duration > 0 && duration < 3600 ? duration : null;

  // Chanson issue de la recherche Genius : son widget officiel est demandé
  // tout de suite, en parallèle. S'il faut s'y rabattre, il est déjà prêt,
  // au lieu d'être demandé seulement après l'échec de toutes les sources.
  const geniusPromise = id ? fetchGeniusSong(id) : null;

  // Fiche Genius retrouvée pour un morceau venu de Spotify (pas d'id fourni).
  let twin = null;
  let twinLooked = false; // recherche faite, même sans résultat : pas de doublon

  const textPromise = (async () => {
    let found = await fetchLyricsAny(artist, title, enabledKeys, ctx, dur);
    // Pas de version synchronisée : dernier essai avec l'écriture de Genius
    // (seulement pour LRCLIB, seule source à avoir la synchro). Inutile quand
    // le titre vient déjà de Genius (id fourni), ou si LRCLIB vient de
    // refuser (limite de débit) : ce serait pareil.
    const lrclibOn = !enabledKeys || enabledKeys.includes('lrclib');
    if (!id && lrclibOn && !ctx.failed && !(found && (found.synced || found.instrumental))) {
      twin = await findGeniusTwin(artist, title);
      twinLooked = true;
      if (twin && !(twin.artist === artist && twin.title === title)) {
        const alt = await fetchLyricsAny(twin.artist, twin.title, ['lrclib'], ctx, dur);
        if (alt && (alt.synced || alt.instrumental || !found)) found = alt;
      }
    }
    return found;
  })();

  let result;
  if (geniusPromise) {
    // Avec le widget Genius en réserve, on n'attend pas indéfiniment les
    // sources lentes (certaines mettent plusieurs secondes à échouer).
    const raced = await Promise.race([textPromise, sleep(TEXT_BUDGET_MS).then(() => TIMED_OUT)]);
    if (raced === TIMED_OUT) {
      const genius = await geniusPromise;
      if (genius.embedHtml) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({
          lyrics: null,
          embedHtml: genius.embedHtml,
          geniusUrl: url && url.startsWith('https://genius.com/') ? url : null,
          // Les sources n'ont pas fini : la page peut encore tenter de trouver
          // une version synchronisée de son côté.
          retryable: true,
        });
      }
      result = await textPromise;
    } else {
      result = raced;
    }
  } else {
    result = await textPromise;
  }

  // Une réponse trouvée est mise en cache par Vercel : rouvrir la chanson
  // redonne exactement les mêmes paroles, sans dépendre de l'humeur des
  // sources ce jour-là. Un échec n'est jamais mis en cache, ni une version
  // sans synchro obtenue pendant une panne de LRCLIB (la synchro existe
  // peut-être, elle n'a juste pas pu être récupérée).
  const CACHED = 'public, s-maxage=86400, stale-while-revalidate=604800';
  const cacheable = result && (result.synced || result.instrumental || !ctx.failed);
  res.setHeader('Cache-Control', cacheable ? CACHED : 'no-store');

  if (result && result.instrumental) {
    return res.status(200).json({ lyrics: null, instrumental: true, source: result.source });
  }

  if (result) {
    return res.status(200).json({
      lyrics: result.lyrics,
      // Version horodatée (format LRC) quand la source en a une : sert au
      // surlignage synchronisé avec la lecture Spotify.
      syncedLyrics: result.synced || null,
      source: result.source,
      // Pas de synchro et LRCLIB en panne : elle existe peut-être, le
      // client peut aller la chercher lui-même.
      retryable: !result.synced && !!ctx.failed,
    });
  }

  // Aucune source texte n'a trouvé la chanson : on propose le widget Genius
  // officiel. Avec l'id de la recherche Genius, il est déjà demandé ; pour un
  // morceau venu de Spotify (suivi, préchargement), on retrouve sa fiche
  // Genius d'abord — même si LRCLIB était en panne, Genius n'en dépend pas.
  let genius = {};
  let geniusUrl = url && url.startsWith('https://genius.com/') ? url : null;
  if (geniusPromise) {
    genius = await geniusPromise;
  } else {
    if (!twinLooked) twin = await findGeniusTwin(artist, title);
    if (twin && twin.id) {
      genius = await fetchGeniusSong(twin.id);
      if (twin.url && twin.url.startsWith('https://genius.com/')) geniusUrl = twin.url;
    }
  }
  if (genius.instrumental) {
    return res.status(200).json({ lyrics: null, instrumental: true, source: 'genius' });
  }

  // Le widget d'une chanson ne change pas : il est gardé en mémoire comme des
  // paroles trouvées (sauf si une source était en panne, le texte existe
  // peut-être).
  if (genius.embedHtml && !ctx.failed) res.setHeader('Cache-Control', CACHED);
  return res.status(200).json({
    lyrics: null,
    embedHtml: genius.embedHtml || null,
    geniusUrl,
    // Une source était en panne : "introuvable" n'est peut-être que passager.
    retryable: !!ctx.failed,
  });
};
