// Copia y pega este código en la app gratuita "Scriptable" de tu iPhone
// Cambia BASE_URL por tu enlace de la nube (ej. https://tu-app.onrender.com) o tu IP local
const BASE_URL = "https://aura-music.tail764cd6.ts.net";

async function createWidget() {
  const w = new ListWidget();
  const grad = new LinearGradient();
  grad.locations = [0, 1];
  grad.colors = [new Color("#3B0D16"), new Color("#0A0809")];
  w.backgroundGradient = grad;
  w.setPadding(14, 16, 14, 16);

  const header = w.addText("AURA · MI SPOTIFY");
  header.font = Font.boldSystemFont(11);
  header.textColor = new Color("#D4AF6A");
  w.addSpacer(8);

  try {
    const req = new Request(`${BASE_URL}/api/widget`);
    const data = await req.loadJSON();
    const tracks = (data.tracks || []).slice(0, 3);

    if (!tracks.length) {
      const empty = w.addText("Abre la app para descargar tu primera canción");
      empty.font = Font.systemFont(12);
      empty.textColor = Color.white();
    } else {
      for (const tr of tracks) {
        const row = w.addStack();
        row.layoutHorizontally();
        row.centerAlignContent();
        row.url = `${BASE_URL}/?play=${encodeURIComponent(tr.trackId)}`;

        const dot = row.addText("▸ ");
        dot.font = Font.boldSystemFont(12);
        dot.textColor = new Color("#D4AF6A");

        const title = row.addText(tr.title);
        title.font = Font.mediumSystemFont(12);
        title.textColor = Color.white();
        title.lineLimit = 1;

        w.addSpacer(5);
      }
    }
  } catch (e) {
    const err = w.addText("Toca para abrir tus canciones offline");
    err.font = Font.systemFont(12);
    err.textColor = new Color("#E5C484");
    w.url = BASE_URL;
  }

  return w;
}

const widget = await createWidget();
if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  widget.presentMedium();
}
Script.complete();
