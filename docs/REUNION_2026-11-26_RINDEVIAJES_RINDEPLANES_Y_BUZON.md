# Reunión 26/11/2026 — Rinde Viajes, Rinde Planes y Buzón de Proveedores

**Reunión de hoy (26/11/2026).** Revisión del portal con el equipo.
**Participantes:** Andree Mungi, Anngie Silva, Abigail Valdera, Adrián Murakami, Gonzalo Laqui.
**Duración:** 1 h 3 min.
**Fuente:** transcripción automática de Teams. Tiene errores de dictado. Los datos dudosos están marcados con *(¿…?)*.

**Cómo usar este documento:** marca `[x]` cada pendiente cuando se complete. Los pendientes están agrupados por proyecto y la lista consolidada por responsable está al final.

---

## Avance al 01/12/2026

**Hecho desde la reunión**
- Panel lateral reagrupado en **Aplicaciones** (Panel Rindegastos, Panel Rindeviajes, Panel Rindeplanes "Pronto") — `417bc47`, 26/11.
- Rinde Viajes: proveedor estandarizado por RUC (razón social SUNAT), automático para gastos nuevos y aplicado a los 13 existentes — `89e3cd8`, 01/12.
- Rinde Planes: mockup de 6 pantallas en `docs/mockups/rindeplanes/`.

**Trabajo adicional (fuera de la reunión) ya en producción**
- Propina considerada en la comparación de montos (`eb6ea1f`); aviso de posible duplicado de comprobantes (`1f515fb`, `0210415`).
- Vouchers de desembolso: cron robusto, columnas fecha/banco/monto/vista previa para el módulo Desembolsos del app, correcciones de N° de operación (`26f0992`, `5396e8a`, `8162785`, `996001c`).

**Pendiente (resumen)**
- **Andree — Rinde Viajes:** descarga masiva de comprobantes (RUC – N° factura – categoría); indicador de aprobado/verificado y viaje terminado; cierre con saldo cero + captura del abono + OCR; registrar el abono desde el panel con aviso por correo; PDF desde Android; licencias de Power Apps; agregar aprobadores al flujo (cuando los definan).
- **Andree — Rinde Planes:** flujo para modificar el monto solicitado; campos obligatorios doctor/centro/marca; configurar la regla de evidencia (cuando la definan).
- **Andree — Rindegastos:** hasta 3 fotos de evidencia; evaluar versión internacional. *(Esto es de la Power App; no se puede confirmar desde este repositorio, marcar si ya se hizo.)*
- **Andree — Buzón:** facturas de Microsoft con nota de crédito integrada (lista de Abigail); factura con importe 0 leída como 1 USD. *(Sin cambios en el código tras la reunión.)*
- **Gonzalo:** punto en el mapa opcional en Mi Cartera; vincular productos con las tablas de Zero.
- **Adrián:** pedirle a Juliana que use Rinde Viajes (viaje a Tacna del 30/11; confirmar si ya lo hizo).
- **Anngie y Abigail:** definir aprobadores de viajes y regla de evidencia (siempre o sobre S/ 100); aprobación para todos los planes o desde cierto monto (con Adrián y Carlos).
- **Todos:** segunda reunión para decidir cómo se piden los productos de Rinde Planes.

---

## Resumen ejecutivo

| # | Proyecto | Estado | Responsable principal |
|:-:|:--|:--|:--|
| 1 | **Rinde Viajes** (panel en el portal) | En producción con un usuario activo (Luis). Hay feedback para refinar el panel y el cierre de viajes | Andree |
| 2 | **Rinde Planes** (nuevo) | Alcance recogido; falta mockup y definir cómo se piden productos | Andree |
| 3 | **Rindegastos** | Ajustes de evidencia y pedido de versión internacional | Andree |
| 4 | **Buzón de Proveedores** | Dos casos de lectura incorrecta por corregir | Andree |
| 5 | **Zero / Mi Cartera** | Punto en el mapa obligatorio que bloquea un pedido | Gonzalo |

---

## 1. Rinde Viajes

### 1.1 Qué se presentó
- Panel nuevo en el portal con tabla de gastos, 4 KPIs (presupuesto aprobado, gastado, saldo disponible, gastos por revisar) y la vista "Viajes y Presupuesto".
- Datos reales: hoy solo los de Luis. El resto son pruebas de Andree.
- El panel lateral se reagrupó: **Aplicaciones** (Rindegastos, Rindeviajes, Rindeplanes) y debajo los módulos restantes.

### 1.2 Feedback recibido

| Tema | Lo que se dijo | Estado |
|:--|:--|:--|
| Barra de línea de crédito | Adrián pidió una barra que llegue al 100 % y cambie de color. Ya existe: se pone roja al excederse y el saldo puede salir negativo. No la había visto porque aún no reportaba gastos | Ya existe, conforme |
| Filtro por colaborador | Anngie lo pide igual que en Rindegastos, para cuando viajen más personas | Cubierto por la vista "Viajes y Presupuesto"; confirmar si piden también el filtro en la tabla de gastos |
| Vista por persona | Anngie y Abigail confirmaron que la vista por persona y por ciudad les sirve | Conforme |

### 1.3 Qué hará contabilidad con la información
- Abigail y Anngie necesitan **seleccionar un viaje y descargar todos sus comprobantes** de una vez.
- Cada archivo se debe llamar **RUC – N° de factura – categoría** (alimentación, hospedaje, transporte/viáticos).
- Quieren un indicador para **aprobar/verificar** cada gasto y marcar **viaje terminado sin observaciones**.

### 1.4 Aprobación de viajes
- Hoy el correo de aprobación le llega a Andree.
- Adrián propone una **lista de distribución** para Carlos y César *(supongo Izaguirre y Zapata)*, de modo que cualquiera de los dos apruebe.
- Andree puede agregar otro destinatario en el flujo de Power Automate, pero necesita que le definan quiénes serán.

### 1.5 Excedentes y cierre del viaje (decisión tomada)
- **Si el colaborador se excede** (ejemplo mostrado: −S/ 84.43): finanzas le abona la diferencia una vez terminado el viaje.
- **Si le sobra saldo:** antes podía reembolsarlo o arrastrarlo al siguiente viaje.
- **Se acordó que no se pueda cerrar el viaje con diferencia**: solo se cierra cuando el saldo sea cero, para que no queden "puchitos" pendientes.
- Para cerrar, el colaborador **adjunta una captura del abono** en una ventana emergente y esa captura le llega a finanzas por correo.
- Andree propone **OCR** para leer el monto de la captura y validar que corresponda.
- No hace falta cuadro de cuentas: ya las conocen y son **por empresa** (por ejemplo, Luis reembolsa a Skinbliss y Juliana a Blisscorp).
- Abigail pide poder **registrar desde el panel el abono del excedente**.

### 1.6 Problemas abiertos

| Problema | Detalle |
|:--|:--|
| PDF desde Android | La app no reconoce PDF subidos desde celulares Android, aunque en iPhone funciona. Andree lo probó con logs y con un Android prestado. Por ahora Luis sube una captura, que se guarda como imagen |
| Proveedor mal leído | Un ticket de Tambo salió con el nombre del cajero ("Selena Castro Vidal"). Andree ajustará la IA y estandarizará la razón social por RUC, como en Rindegastos |
| Licencias | Andree preguntó si todos los viajeros necesitarán licencia de Power Apps. Quedó sin respuesta |

### 1.7 Próximos usuarios
- Juliana viaja a Tacna el lunes 30/11 y ya solicita viáticos. Adrián le pedirá que use la app.
- Evidencia: en Rinde Viajes **no es necesaria**, basta la captura.

### 1.8 Pendientes de Rinde Viajes
- [ ] Definir quiénes aprueban los viajes y agregarlos al flujo de aprobación *(Anngie, Abigail y Adrián definen; Andree configura)*
- [ ] Descarga masiva de comprobantes por viaje, con nombre RUC – N° factura – categoría *(Andree)*
- [ ] Indicador de aprobado/verificado por gasto y de viaje terminado sin observaciones *(Andree)*
- [ ] Cierre de viaje solo con saldo cero, con ventana para adjuntar la captura del abono *(Andree)*
- [ ] Validar con OCR el monto de la captura del abono *(Andree)*
- [ ] Registrar desde el panel el abono del excedente y avisar al usuario por correo *(Andree)*
- [ ] Investigar el problema de PDF desde Android *(Andree)*
- [x] Corregir la lectura del proveedor del ticket de Tambo y estandarizar el nombre por RUC *(Andree)* — **hecho 01/12/2026** (`89e3cd8`): el proveedor de cada gasto de Rinde Viajes se reemplaza por la razón social de SUNAT según su RUC, de forma automática en el cron y con los 13 gastos existentes ya corregidos (el ticket de Tambo ahora dice TIENDAS TAMBO S.A.C.). No se ajustó el prompt de la IA: el nombre del cajero se corrige por RUC
- [ ] Aclarar el tema de licencias de Power Apps para los viajeros *(Andree)*
- [ ] Pedirle a Juliana que use Rinde Viajes en su viaje a Tacna *(Adrián)*

---

## 2. Rinde Planes (nuevo)

### 2.1 Qué es
Adrián lo describe como una fusión de Rindegastos y Rindeviajes: un **plan** agrupa los gastos, igual que un viaje agrupa los suyos. Alimentará **Atribución de Costos**.

**Casos de uso**
- Activaciones o "Skin Day": catering, decoración, regalos, muestras, ruleta.
- Cenas o almuerzos con doctores.
- Gastos de representación: presentes por cumpleaños o inauguraciones, arreglos fúnebres, apoyo social.

### 2.2 Reglas que salieron
- **Campos obligatorios:** doctor, centro o marca. Las activaciones son por marca y por clínica o ciudad.
- **Presupuesto:**
  - Mínimo de S/ 300 a 350, aprobado por Carlos, que a veces lo ajusta (de 500 a 400).
  - Los excesos son frecuentes (por ejemplo 300 aprobados y 380-400 gastados).
  - Muchas activaciones pequeñas se pagan del viático; se pide presupuesto aparte cuando el monto es importante.
- **Aprobación:**
  - Por correo, con la misma lógica de Rinde Viajes.
  - Adrián sugiere probar sin aprobación bajo S/ 300, pero se arranca con aprobación para todos.
- **Monto modificable:** a diferencia de Rinde Viajes, el monto aún no está preaprobado. Falta un flujo para que el aprobador lo cambie y el solicitante vea su comentario.
- **Gastos dentro del plan:** no habrá tipos fijos. Todo va bajo la activación solicitada, con una especificación en cada factura.
- **Evidencia:** aquí sí la quieren, porque contabilidad la pide, sobre todo en consumos de más de S/ 100.
- **Mediciones deseadas:** cuánto se dio versus cuánto se excedieron, y cuánto se gasta en activaciones por marca.

### 2.3 Cómo se piden los productos del plan (muestras, sorteos)
No se decidió. Hay tres opciones sobre la mesa:

| Opción | Descripción | Quién la apoya |
|:--|:--|:--|
| 1 | Modificar Zero para vincular planes | Nadie; Adrián ya le ve "peros" |
| 2 | Una versión de Zero para el visitador, ligada al plan | Adrián, Andree, Gonzalo y Anngie (tendencia) |
| 3 | Pedir los productos dentro de Rinde Planes | Gonzalo la ve más fácil y rápida |

- **Argumento de Adrián:** los Rinde* son auditoría de lo gastado (importa la factura o boleta), mientras que Zero es solicitud (puedes pedir 100 y recibir 38).
- **Riesgo de la opción 2 (Andree):** pedirle tanto al vendedor puede generar fricción.
- **Condición de la opción 3 (Gonzalo):** requiere comunicación bidireccional con las tablas de Zero, y los campos nuevos irían fuera de esas tablas.
- Se evalúa también una aplicación aparte ("Rinde Zero").

### 2.4 Pendientes de Rinde Planes
- [x] Armar el mockup de Rinde Planes con lo conversado *(Andree)* — **hecho 26/11/2026**: 6 pantallas en `docs/mockups/rindeplanes/` (inicio, nuevo plan, resumen, dentro del plan, registrar gasto, revisar gasto). Falta confirmarlo con Adrián, Anngie y Abigail
- [ ] Diseñar el flujo para modificar el monto solicitado *(Andree)*
- [ ] Hacer obligatorios doctor, centro o marca *(Andree)*
- [ ] Evidencia obligatoria sobre S/ 100 en Planes, o siempre *(Anngie y Abigail definen; Andree configura)*
- [ ] Decidir con Carlos si hay aprobación para todos o desde cierto monto *(Adrián, Anngie y Abigail)*
- [ ] Segunda reunión para decidir cómo se piden los productos *(todos)*
- [ ] Conversar con Andree cómo vincular productos con las tablas de Zero *(Gonzalo)*

---

## 3. Rindegastos

### 3.1 Evidencia fotográfica
- Ya se puede adjuntar una foto desde la **galería**, además de la cámara.
- Hoy admite **una sola foto**. Abigail pidió admitir más (hay consumos de todo el día en cafeterías).
- Andree pondrá un **máximo de 3 fotos**, para no llenar Dataverse (cerca de 20 GB).
- La evidencia no es obligatoria para todos los tipos de gasto (ejemplo: atención al personal no la pide).
- Idea de Andree: que la foto sea obligatoria cuando el monto supere S/ 100, o siempre, a decisión de ellas.

### 3.2 Versión internacional
- Andrés Chirinos pidió que Rindegastos funcione a nivel internacional.
- Adrián plantea que sea una versión aparte (sin SUNAT y con otras divisas) o la misma aplicación.
- Andree: se puede copiar la arquitectura, quitar la búsqueda en SUNAT y manejar divisas.

### 3.3 Pendientes de Rindegastos
- [ ] Permitir varias fotos de evidencia, con un máximo de 3 *(Andree)*
- [ ] Definir si la foto es obligatoria siempre o solo sobre S/ 100 *(Anngie y Abigail)*
- [ ] Evaluar la versión internacional (monedas y sin SUNAT) *(Andree)*

---

## 4. Buzón de Proveedores

Casos de lectura incorrecta que reportó Abigail, quien hace una auditoría exhaustiva.

| Caso | Detalle | Causa probable |
|:--|:--|:--|
| Factura de Microsoft con nota de crédito integrada | La factura G…4098 viene en un PDF de 5 hojas con la nota de crédito (S/ 347.20) en la hoja 3. Abigail dice que el importe correcto es 4,340 *(¿?)* y el sistema leyó otro. Hay varios casos iguales y mandó la lista por WhatsApp | Microsoft entrega todo desglosado en un solo PDF y la lectura automática no entiende ese contexto |
| Factura con importe 0 | La que termina en 261 salió como 1 USD | Andree sospecha que tomó el campo "cantidad" como valor |

### Pendientes del Buzón
- [ ] Revisar la lista de facturas de Microsoft que envió Abigail y corregirlas *(Andree)*
- [ ] Ajustar la instrucción de la IA para facturas de Microsoft con nota de crédito integrada *(Andree)*
- [ ] Corregir la lectura de la factura con importe 0 *(Andree)*

---

## 5. Zero / Mi Cartera

- Un cliente (Walter) no podía pasar un pedido porque la app **exige marcar un punto en el mapa**. Su dirección es "José del Llano 331", que el buscador de Leaflet no ubica.
- Adrián pidió que el punto en el mapa sea **opcional** y que no se acepten puntos falsos, porque dejarían de servir.
- Gonzalo lo corregirá en el momento. Como alternativa, se puede abrir Google Maps para ubicar la coordenada exacta.
- El cliente además dijo que la app se le cerró de la nada.

### Pendientes de Zero / Mi Cartera
- [ ] Hacer opcional el punto en el mapa y avisar a Walter *(Gonzalo)*

---

## Decisiones tomadas hoy

- [x] El viaje solo se puede cerrar con saldo cero; el excedente o el saldo se regulariza antes con una captura del abono.
- [x] La evidencia no es necesaria en Rinde Viajes y sí en Rinde Planes.
- [x] Límite de 3 fotos de evidencia en Rindegastos.
- [x] La barra de línea de crédito de Rinde Viajes está bien como está.
- [x] La tendencia para productos en Rinde Planes es la opción 2 (versión de Zero para el visitador), pendiente de decisión final.

## Preguntas abiertas

- ¿Quiénes aprobarán los viajes además de Andree? *(Carlos y César, por confirmar)*
- ¿La evidencia de Rinde Planes es obligatoria siempre o solo sobre S/ 100?
- ¿Rinde Planes pedirá aprobación para todos los montos o solo desde cierto monto?
- ¿Todos los viajeros necesitarán licencia de Power Apps?
- ¿Los productos de un plan se piden dentro de Rinde Planes o en una versión de Zero?

---

## Lista consolidada por responsable

### Andree
- [ ] Agregar aprobadores de Rinde Viajes al flujo (cuando los definan)
- [ ] Descarga masiva de comprobantes por viaje (RUC – N° factura – categoría)
- [ ] Indicador de aprobado/verificado y viaje terminado
- [ ] Cierre de viaje solo con saldo cero, con captura del abono y validación por OCR
- [ ] Registrar el abono del excedente desde el panel y avisar al usuario por correo
- [ ] Investigar el problema de PDF desde Android
- [x] Corregir proveedor del ticket de Tambo y estandarizar por RUC (01/12)
- [ ] Aclarar el tema de licencias de Power Apps
- [x] Mockup de Rinde Planes (26/11)
- [ ] Flujo de modificación del monto
- [ ] Hasta 3 fotos de evidencia en Rindegastos
- [ ] Evaluar la versión internacional de Rindegastos
- [ ] Corregir facturas de Microsoft con nota de crédito y la de importe 0

### Gonzalo
- [ ] Hacer opcional el punto en el mapa de Mi Cartera
- [ ] Conversar con Andree cómo vincular productos con las tablas de Zero

### Adrián
- [ ] Pedirle a Juliana que use Rinde Viajes en su viaje a Tacna del 30/11

### Anngie y Abigail
- [ ] Definir quiénes aprueban los viajes
- [ ] Definir la regla de evidencia obligatoria (siempre o sobre S/ 100)
- [ ] Reportar por el grupo cualquier otro feedback

### Todos
- [ ] Segunda reunión para decidir cómo se piden los productos en Rinde Planes
