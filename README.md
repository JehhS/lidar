# Escaneo 3D a SketchUp o a la impresora

Página web de uso personal que abre un escaneo hecho con el iPhone, lo muestra en 3D, lo limpia y lo
exporta: las habitaciones a SketchUp (`.skp` limpio o malla `.dae`) y las piezas a
impresión 3D (`.stl`, en milímetros y como sólido cerrado).

Publicada en https://jehhs.github.io/lidar/ con cada cambio en `main`.

Todo ocurre en el navegador: no hay servidor y los escaneos no salen del dispositivo.

## Por qué el escaneo se hace con otra app

Safari en iPhone no da acceso al LiDAR a las páginas web (no implementa WebXR), y los demás navegadores
de iOS tampoco. El escaneo se hace con una app nativa que exporte una malla (por ejemplo Scaniverse, en
modo Mesh) y acá se importa el GLB, OBJ o PLY. Una app propia necesitaría una Mac con Xcode.

## Qué hace con una habitación

1. Pasa a Z arriba, aplica la corrección de escala y endereza las paredes con los ejes.
2. Pone el piso en cero (la altura con más superficie horizontal, no el punto más bajo).
3. Suelda vértices, corta el techo si se pide y quita pedazos sueltos: los de menos de 30 cm y los chicos
   que quedaron lejos de la habitación.
4. Simplifica con meshoptimizer, cuidando esquinas y cambios de color.
5. Exporta COLLADA con hasta 24 materiales de color. Las texturas no se exportan; para tenerlas,
   SketchUp también puede importar el GLB original.

## Qué hace con una pieza

El LiDAR solo no alcanza para detalles finos (±1 cm medido en un iPhone 12 Pro; no hay datos publicados del
17 Pro, que es el que se usa acá), así que las piezas se escanean con fotos, idealmente con Object Capture.

1. Nivela la pieza con tres puntos marcados sobre la mesa y pasa a milímetros.
2. Tapa los huecos. Si la superficie tiene errores que impiden cerrarla, la reconstruye con meshoptimizer.
3. Corta la base con manifold-3d, que garantiza un sólido válido, y conserva la parte más grande.
4. Exporta STL binario apoyado en la cama.

## Desarrollo

```
npm ci
npm run dev     # servidor local, accesible también desde el celular en la misma red
npm test
npm run build   # genera dist/index.html, un único archivo que se abre con doble clic
```

## Habitación limpia (.skp)

En modo habitación, además de la malla, la página arma un modelo limpio y lo descarga como `.skp`. Todo se
calcula en el navegador, sin servidor ni servicios de IA.

- `src/room.ts` reconoce contorno, plano del techo, aberturas y muebles a partir de la malla alineada.
- `src/parts.ts` los convierte en cuerpos cerrados con nombre y etiqueta; `src/plan.ts` los dibuja y
  `src/skp.ts` los escribe con [OpenSKP](https://github.com/iamahsanmehmood/openskp) (formato 2021 o posterior).

Las pistas que usa, además de la forma:

- **Puerta o portón cerrados:** cambian de color respecto de la pared y llegan al piso. Una puerta cerrada del
  mismo color que la pared no se distingue; conviene escanearla abierta.
- **Espejo:** lo que se ve detrás repite la habitación, dada vuelta.
- **Entrepiso:** de un lado no hay pared a la altura de una persona y el piso sigue.
- **Baño:** una bañera de pared a pared, o un espejo en un ambiente chico, habilita inodoro, bidet y vanitory.

Límites: una habitación por escaneo, paredes en ángulo recto, un solo plano de techo y espesor de pared supuesto (15 cm).
