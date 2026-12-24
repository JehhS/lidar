# Escaneo LiDAR a SketchUp

Página web de uso personal que abre un escaneo hecho con el LiDAR del iPhone, lo muestra en 3D, lo
limpia y lo exporta a SketchUp de escritorio (`.dae`) en metros y con pocas caras.

Todo ocurre en el navegador: no hay servidor y los escaneos no salen del dispositivo.

## Por qué el escaneo se hace con otra app

Safari en iPhone no da acceso al LiDAR a las páginas web (no implementa WebXR), y los demás navegadores
de iOS tampoco. El escaneo se hace con una app nativa que exporte una malla (por ejemplo Scaniverse, en
modo Mesh) y acá se importa el GLB, OBJ o PLY. Una app propia necesitaría una Mac con Xcode.

## Qué hace con la malla

1. Pasa a Z arriba, aplica la corrección de escala y endereza las paredes con los ejes.
2. Pone el piso en cero (la altura con más superficie horizontal, no el punto más bajo).
3. Suelda vértices, corta el techo si se pide y quita pedazos sueltos de menos de 30 cm.
4. Simplifica con meshoptimizer, cuidando esquinas y cambios de color.
5. Exporta COLLADA con hasta 24 materiales de color. Las texturas no se exportan; para tenerlas,
   SketchUp también puede importar el GLB original.

## Desarrollo

```
npm ci
npm run dev     # servidor local, accesible también desde el celular en la misma red
npm test
npm run build   # genera dist/index.html, un único archivo que se abre con doble clic
```
