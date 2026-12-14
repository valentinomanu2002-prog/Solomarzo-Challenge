# Solo Q Challenge

Página con la tabla del challenge. Cada 30 minutos GitHub corre un script que trae las partidas de Riot, recalcula los puntos y actualiza la página.

## Puesta en marcha (una sola vez)

1. **API key de Riot**
   - Entrá a https://developer.riotgames.com con tu cuenta de Riot.
   - Para probar ya mismo, la "Development API Key" que aparece en el dashboard sirve, pero vence cada 24 h.
   - Para que funcione todo el challenge sin tocar nada: en "Register Product" elegí **Personal API Key**, poné que es una página privada para un challenge entre 5 amigos que muestra sus partidas de Solo/Duo y Flex. Cuando la aprueben, no vence.

2. **Repositorio en GitHub**
   - Creá una cuenta en github.com si no tenés.
   - New repository → nombre `soloq-challenge` → **Public** → Create.
   - "uploading an existing file" → arrastrá todo el contenido de esta carpeta (incluida la carpeta `.github`; si tu sistema la oculta, mirá la nota abajo) → Commit.

3. **Guardar la key como secreto**
   - En el repo: Settings → Secrets and variables → Actions → New repository secret.
   - Name: `RIOT_API_KEY` · Secret: tu key → Add secret.
   - Si usás la Development key, hay que actualizar este secreto todos los días.

4. **Prender la página**
   - Settings → Pages → Source: "Deploy from a branch" → Branch: `main` / `(root)` → Save.
   - En 1 o 2 minutos queda en `https://TU-USUARIO.github.io/soloq-challenge/`.

5. **Cargar a los jugadores**
   - Editá `config.json` en GitHub (ícono del lápiz) y reemplazá los 5 `riotId` por los reales, con el formato `Nombre#TAG` tal cual aparece en el cliente. `nick` es el nombre que se ve en la página.
   - Al guardar, se ejecuta solo. Para forzarlo: pestaña Actions → "Actualizar challenge" → Run workflow.

Nota sobre `.github`: si al arrastrar no se sube esa carpeta, en GitHub hacé Add file → Create new file, escribí como nombre `.github/workflows/update.yml` y pegá el contenido de ese archivo.

## Cambiar reglas o fechas

Todo está en `config.json`. Los puntos se recalculan desde cero en cada corrida, así que cambiar una regla aplica a todas las partidas.

- `title` / `subtitle`: nombre del torneo y texto de abajo del título.
- `start` / `end`: inicio y fin (hora Argentina).
- `win` / `loss`: puntos por victoria y derrota.
- `metricWin` / `metricLose` / `metricTie`: puntos por cada métrica (KDA, participación en kills, visión, impacto) en la que le ganás, perdés o empatás a tu rival de línea.
- `streakFrom` / `streakBonus`: bonus de racha.
- `queueMultiplier`: `420` es Solo/Duo y `440` es Flex.
- `duoMultiplier`: cuánto vale una partida de Solo/Duo jugada en dúo (con alguien del challenge, o dúo probable).
- `divisionPoints`: puntos por división neta ganada o perdida.
- `minGames`: partidas mínimas para poder ganar.
- `maxGamesPerDay`: cuántas partidas por día suman (`null` = sin tope).
- `maxGamesTotal`: cuántas partidas suman en todo el challenge (`null` = sin tope).

## Fotos

- `img/icon.png`: la imagen de la pestaña (cuadrada).
- `img/banner.jpg`: la foto de arriba de todo (horizontal, ideal 1600x500 o más). Si no existe, se ve un fondo dorado y azul.

Para cambiarlas, subí un archivo con el mismo nombre dentro de la carpeta `img`.
