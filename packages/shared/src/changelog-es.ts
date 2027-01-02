import type { ChangelogEntry } from "./changelog.js";

export const esEntries: ChangelogEntry[] = [
  {
    version: "0.26.0",
    highlights: [
      "Abre los editores de complementos compatibles en una ventana independiente y vuelve a acoplarlos sin perder tus cambios.",
      "Prueba el tema de un complemento durante 15 segundos. Si no confirmas que quieres conservarlo, se restaura el tema anterior.",
      "Pega en tu mensaje el enlace de una sesión de otro proyecto local para compartir un fragmento de la conversación.",
      "Previsualiza una habilidad antes de importarla para un solo subagente personalizado. Los demás roles no la heredan.",
      "Gestiona modelos y cambia los ajustes de conversación y comportamiento desde un navegador vinculado con control total.",
      "Haz más desde un navegador vinculado: revisa planes, gestiona proyectos, tareas programadas y complementos, y usa el navegador integrado del ordenador.",
      "Las conexiones del navegador y de los hosts remotos se recuperan solas tras la suspensión o un cambio de red.",
      "Con el cuadro de mensaje vacío, pulsa Alt+Enter (Option+Enter en Mac) para enviar el primer mensaje normal en cola.",
      "Los hosts remotos salen de la fase experimental: vincula otro PI-Desktop o aiuo-host directamente mediante RACP cifrado desde la nueva configuración de hosts remotos.",
      "La WebUI mantiene la densidad compacta de escritorio con ratón, conserva borradores en el móvil con gestos táctiles y renderiza imágenes de sesión, fórmulas LaTeX, notas al pie y código resaltado.",
      "Alt+Space encuentra aplicaciones de Windows por nombre localizado, pinyin y ejecutable, con iconos más nítidos, hasta 64 elementos fijados y superficie translúcida en Windows y macOS.",
      "Elige tamaño, calidad, fondo o formato al generar o editar imágenes en modelos compatibles y consulta mensajes de error del proveedor con datos sensibles redactados.",
      "Elige 日本語 en Configuración → Apariencia → Idioma para usar la interfaz y las notas de la versión en japonés, con detección automática en sistemas en japonés.",
      "Los menús, las tarjetas flotantes y las sesiones activas de Expertos de sesión siguen el idioma de la app cuando hay traducciones disponibles y se actualizan al instante al cambiar de idioma.",
      "Desplázate o usa Flecha abajo más allá de las primeras 50 coincidencias de archivos @ para cargar el resto bajo demanda en espacios de trabajo locales completos; avisos más claros para claves API restringidas al cliente oficial y fallos de descarga de imágenes, y las pestañas compartidas del gestor de archivos permanecen inactivas hasta seleccionarlas.",
      "Reemplazar una carpeta de proyecto existente ya no crea duplicados, el autocompletado de archivos @ ahora indexa y busca todas las carpetas de un grupo de proyectos, y las descargas de URL de imágenes generadas respetan las rutas proxy del sistema, personalizadas y PAC.",
    ],
  },
  {
    version: "0.25.2",
    date: "2026-12-27",
    highlights: [
      "Usa /compact seguido de una instrucción para resumir la conversación actual antes de enviar la tarea.",
      "Invoca Session Experts versionados desde los plugins activados: su avatar y sus detalles aparecen junto al selector de permisos y la elección queda fijada al enviar el primer mensaje.",
      "Agent y PTC son los modos base, mientras que Plan y Goal comparten un único espacio de tarea exclusivo; escribe /plan o /goal, o usa el menú +, para fijar una ficha de tarea al inicio de un borrador que permanece en memoria hasta enviarlo.",
      "Se conserva el historial de chats. Se retiran los modos personalizados y los planes y objetivos pendientes de la versión anterior se archivan sin reanudarse.",
      "Pulsa Cmd+F en Mac o Ctrl+F en Windows y Linux para buscar en los mensajes cargados del chat actual. Usa Enter y Mayús+Enter para recorrer los resultados.",
      "Arrastra el tamaño del contexto en el selector de modelos para reducir el límite de cada modelo ajustable hasta 128K. Haz doble clic para restablecerlo.",
      "Envía los informes periódicos a una conversación existente con el mismo espacio de trabajo y modo.",
      "Busca servicios de IA configurados por nombre, cuenta, URL o ID de modelo en Ajustes.",
      "Abre el contexto de la sesión en la WebUI de la red local para ver la rama, los archivos modificados y el progreso de las tareas desde el móvil.",
    ],
  },
  {
    version: "0.25.1",
    date: "2026-12-21",
    highlights: [
      "Las tareas de Bash en segundo plano y los subagentes siguen funcionando entre turnos sin bloquear el turno actual, y sus resultados vuelven automáticamente en un turno nuevo.",
      "Si al reescribir una conversación no se puede confirmar que el trabajo en segundo plano se detuvo, la reescritura ahora se detiene con un error en lugar de truncar la transcripción mientras aún pueden llegar resultados.",
      "Los controles Detener de Task, subagentes y tareas en segundo plano comparten un mismo estado de ocupado en TaskDock, las vistas de detalle y el compositor, y los avisos de detención fallida permanecen en su conversación.",
      "Las tarjetas de contexto de sesión cambian de sesión más rápido, ajustan su tamaño con menos saltos, se abren automáticamente solo cuando llega contexto nuevo y suavizan los cambios de diseño.",
      "El Administrador de archivos incluido añade acoplamiento en la barra lateral izquierda o derecha y vistas previas de Markdown.",
      "El uso del equipo en Windows reconoce las ventanas elevadas por su nivel de integridad: las ventanas del mismo nivel funcionan, mientras que las de mayor integridad y los campos de contraseña siguen protegidos.",
      "La compactación automática ahora cuenta las actualizaciones previstas de mensajes del sistema y esquemas de herramientas antes de decidir compactar, evitando solicitudes demasiado grandes.",
      "Windows ya puede conectarse con autenticación por contraseña SSH mediante un cliente OpenSSH compatible, y al crear un proyecto remoto se distinguen los directorios denegados o inexistentes de los fallos de conexión, incluidas las rutas escritas a mano.",
      "Public WebUI ya está disponible por separado en Configuración → Sistema: establece una contraseña y apunta un proxy inverso HTTPS en la misma máquina al upstream mostrado. No hace falta un dominio o IP fijos; el puerto LAN conserva su dirección directa y sus comprobaciones de emparejamiento, y explica las solicitudes de proxy rechazadas.",
      "En el navegador integrado, elige Seleccionar un elemento y haz clic en un elemento para adjuntar su HTML al borrador actual; revisa o elimina el archivo antes de enviarlo y pulsa Escape para cancelar la selección.",
      "Los plugins de confianza pueden congelar sus propias instrucciones de sistema por sesión, modo y ventana de contexto; restaurar una sesión reutiliza las secciones autorizadas sin congelar las reglas de Desktop ni los hooks dinámicos de otros plugins.",
      "Las mejoras oficiales pueden incluir un resumen acotado de memoria de usuario y proyecto cuando la recuperación de IA está activada: el resumen permanece fijo entre turnos y reinicios hasta el siguiente punto de control de contexto, la recuperación lee datos actuales incluso en conversaciones en segundo plano y las escrituras de IA siguen siendo una opción aparte.",
      "La vista Artefactos de sesión del Administrador de archivos agrupa las versiones guardadas por archivo o turno de usuario, independientemente de Git: compara el texto conservado, muestra el original o guarda una nueva copia, también en conversaciones sin proyecto.",
      "Los comandos Bash locales de un turno de sesión reciben ahora un PI_OUTPUT_DIR por ejecución para los entregables generados, mientras el Host conserva versiones de archivo acotadas aparte del scratch, los cambios del espacio de trabajo y el rollback de revisión.",
      "Las conversaciones de Desktop pueden cambiar de modelo y nivel de razonamiento durante una tarea activa: la selección guardada se aplica en la siguiente solicitud normal al modelo, conservando el flujo actual y sus reintentos, las herramientas y resultados ya iniciados, y la misma conversación y turno.",
      "El compositor muestra si el cambio de modelo está en cola o si su entrega falló o es desconocida; las tareas que terminan antes de otra solicitud conservan la elección para el siguiente turno del usuario, los subagentes existentes mantienen su propio modelo y Pi nativo, las sesiones de Host remoto y los entornos sin interfaz conservan sus capacidades actuales.",
      "Los plugins con acceso de lectura al espacio de trabajo pueden descubrir el directorio scratch de la sesión local activa sin cambiar las carpetas registradas del proyecto.",
      "Los enlaces de chat e imágenes en Windows conservan los separadores de ruta antes de la puntuación, de modo que los archivos en directorios de sesión .pi-desktop se abren en la ruta prevista.",
      "Los ejes de tipografía de la respuesta ahora son independientes: el tamaño del texto de respuesta ajusta la respuesta de la IA, sus bloques de código y la burbuja de indicación, mientras el tamaño del texto de la interfaz solo mueve la interfaz, y los selectores de fuente de respuesta y código aplican su propia fuente en lugar de heredar la pila de la interfaz. Una instalación que solo tenía tamaño de interfaz conserva el tamaño de transcripción que ya mostraba, y las copias de seguridad portátiles y la sincronización de configuración ahora incluyen el tamaño de respuesta, la fuente de respuesta y la marca de ejes tipográficos.",
      "El Administrador de archivos incluido se actualizó a 0.16.0: los artefactos de sesión ahora admiten vistas de árbol y lista con un control para expandir o contraer todo, y la vista comparte el diseño del área de trabajo, la navegación por carpetas de sesión y las vistas previas.",
      "Las conversaciones de LAN WebUI pueden elegir el nivel de razonamiento: toca el chip junto al modelo para elegir entre los niveles que admite el modelo actual, también desde la página de nueva conversación, y el siguiente turno lo usa tanto en el teléfono como en Desktop.",
    ],
  },
  {
    version: "0.25.0",
    date: "2026-12-19",
    highlights: [
      "Cambia el modelo o el nivel de razonamiento mientras se ejecuta una tarea: la siguiente solicitud al modelo en el mismo turno usa tu nueva elección sin reiniciar el trabajo.",
      "Las tareas programadas ofrecen plantillas listas, como limpieza semanal de worktrees, informe semanal del proyecto y resumen diario de GitHub, que rellenan el formulario de creación.",
      "Arrastra el borde inferior de Sesiones recientes en la barra lateral para ajustar su altura. La altura y el estado plegado se recuerdan, y se cargan más sesiones al desplazarte.",
      "En el cuadro de redacción, Intro o un clic adjunta una carpeta como tarjeta extraíble, y las tarjetas de archivos y carpetas se pueden copiar y pegar dentro de un borrador.",
      "Si desactivaste las tareas programadas de forma global, las que sigan activas se reanudarán tras la actualización. Ocultarlas en la barra lateral no las detiene. Pausa cada tarea que quieras detener.",
      "Elige la compresión de pi-desktop, el estilo Codex o una estrategia de un complemento de confianza para todas las conversaciones.",
      "Elige PTC en el cuadro de texto o escribe /ptc-mode para agrupar llamadas a herramientas en un script aislado. Cada llamada respeta tus permisos.",
      "Pasa el cursor sobre el uso de una respuesta para ver la caché, la salida y las llamadas al modelo. El panel de contexto permite comparar solicitud, turno y sesión.",
      "En Ajustes → Comportamiento puedes archivar automáticamente las sesiones tras 7, 14 o 30 días de inactividad. La barra lateral se actualiza con más fluidez cuando hay muchas sesiones.",
      "Si la ventana se bloquea, elige «Recargar interfaz» en el aviso o en la bandeja del sistema sin interrumpir las tareas en curso.",
      "La revisión local resalta la sintaxis del código en los cambios registrados y se adapta al tema claro u oscuro.",
      "Computer use ya funciona en Windows mediante UI Automation y recurre a la entrada real de ratón y teclado cuando un control no ofrece una acción de accesibilidad.",
      "Haz clic en una imagen de la conversación para verla en un visor superpuesto al chat: recorre las imágenes de ese mensaje, amplía con el gesto de pellizco o los controles de zoom y desplázate arrastrando o con la rueda.",
      "Los agentes pueden mostrar capturas de pantalla e imágenes guardadas dentro de la conversación en lugar de solo enlazar el archivo.",
      "La tarjeta de contexto de la sesión solo se abre sola cuando llega contexto nuevo, una vez por visita, y los plugins pueden mostrar listas compactas en ella.",
      "Las listas de colaboración mantienen accesibles todas las sesiones de trabajo en un área desplazable, y la sesión principal indica cuándo hay trabajo secundario en curso.",
      "Los modos personalizados con permiso de Agent ya pueden enviar y recibir mensajes de colaboración.",
      "Los navegadores de la WebUI en red local siguen ahora los permisos de herramientas de la sesión de escritorio, y los dispositivos recién vinculados pueden decidir cada solicitud de herramienta de forma predeterminada.",
      "Los ajustes de MCP marcan los servidores omitidos porque el espacio de trabajo ya tiene 16 servidores activos, y detener un servidor heredado mientras se conecta ya no deja una conexión abierta.",
      "Las conversaciones muy largas se abren más rápido al cargar primero el contexto reciente y el historial anterior bajo demanda, y se recuperan correctamente tras un guardado interrumpido.",
      "El navegador del panel de trabajo muestra el estado de la página actual en cuanto aparece su barra de herramientas.",
      "El Dock y la barra de tareas ya no muestran un contador de no leídos; los resultados de las tareas aparecen en la barra lateral de sesiones y en las notificaciones del sistema.",
      "El runtime de Pi se actualiza a la 1.10.0: más errores temporales del proveedor se reintentan automáticamente y los modelos de imagen de OpenRouter usan el endpoint en el que se sirve cada uno.",
      "Elige GPT-6.3 Astra en las cuentas de la API de OpenAI y de ChatGPT que lo ofrezcan.",
      "Los scripts de Codemode pueden usar api() para consultar las herramientas y los argumentos disponibles en la sesión actual.",
      "Los complementos pueden mostrar controles sencillos en el chat sin cargar código de interfaz propio y cargar componentes más complejos solo cuando se necesiten.",
    ],
  },
  {
    version: "0.24.0",
    date: "2026-11-24",
    highlights: [
      "Vincula un móvil, una tableta o un ordenador en la misma red local para continuar chats de escritorio, explorar proyectos y cambiar el modelo de la sesión desde el navegador.",
      "Permite que un dispositivo de confianza de la WebUI en red local apruebe o rechace solicitudes de herramientas en las tareas que inició, sin cambiar los permisos de la sesión.",
      "Adjunta archivos e imágenes a los mensajes de la WebUI en red local. El borrador se conserva si falla el envío.",
      "La WebUI en red local se abre en una conversación nueva que se crea con el primer mensaje; las conversaciones recientes y los proyectos están en un menú lateral en el móvil y en una barra lateral en ventanas anchas del navegador.",
      "Abre el gestor de archivos una vez para añadir su pestaña a las demás sesiones del proyecto. Cerrar la pestaña o abrir el panel lateral solo afecta a la sesión actual.",
      "Los saltos de línea ya no añaden líneas ni caracteres invisibles de más. Deshacer restaura la última línea vacía eliminada.",
      "Las habilidades seleccionadas en el menú / aparecen como etiquetas individuales en el editor.",
      "Edita los roles y las habilidades incluidos en los ajustes de Modos, organiza roles privados de agente y limita las tareas delegadas a las herramientas y archivos necesarios.",
      "Consulta el estado y el uso de los subagentes en la tarjeta de contexto de la sesión y elige Topología o Filas individuales en los ajustes de conversación.",
      "Los comandos Bash de larga duración devuelven el control tras una espera inicial y siguen en segundo plano; opcionalmente informan del resultado y reanudan una conversación inactiva.",
      "Envía texto seleccionado y referencias de líneas del Administrador de archivos al Composer, y pega archivos de imagen como adjuntos de imagen.",
      "Los plugins pueden añadir entradas a la barra lateral izquierda que se abren como páginas centrales y definir vistas globales, por proyecto o por conversación; las vistas de proyecto se mantienen al cambiar de conversación dentro del mismo proyecto.",
      "Los servidores MCP heredados se reconectan tras fallos transitorios de HTTP+SSE en lugar de quedar inutilizables.",
      "Activa opcionalmente scripts de Codemode aislados, con ejecución limitada y asistentes de modelos; desactivado por defecto.",
      "Activa la reproducción de bloques de pensamiento sin firma en modelos personalizados compatibles con Anthropic; sin activarla, se mantiene el comportamiento existente.",
      "Las solicitudes Chat Completions compatibles con Mistral ya no reciben el campo store de OpenAI, que no está admitido.",
      "Las etiquetas de proyecto en Recientes conservan espacio junto a títulos largos; los proyectos siguen accesibles con ampliación elevada.",
      "Mejoras en referencias de archivos y líneas del Composer, pegado de imágenes, recuperación de sesiones tras compactar y restauración de ventanas en Windows/macOS.",
      "Corregidos la sincronización de configuración tras borrados en un solo lado, las reconexiones MCP, las rutas de herramientas malformadas y varios problemas de barra lateral, selector de modelos y paneles de plugins.",
    ],
  },
  {
    version: "0.23.0",
    date: "2026-11-19",
    highlights: [
      "Activa OpenAI Fast para cada modelo y usa /fast en una conversación para solicitar prioridad; puede consumir antes los límites de tu suscripción o aumentar el coste por token.",
      "Las visualizaciones integradas cargan más rápido con asistentes de gráficos reutilizables; los scripts fallidos ahora muestran errores útiles en lugar de tarjetas en blanco.",
      "Prueba los servidores MCP desde la carpeta del proyecto seleccionado; tras una prueba correcta, las sesiones del proyecto pueden recuperar conexiones fallidas que estén inactivas.",
      "Al reconstruir el entorno del agente, el historial conserva el razonamiento del proveedor y las firmas de llamadas a funciones de Gemini para la siguiente solicitud.",
      "El indicador de contexto muestra la estimación compactada en cuanto termina una compactación manual o automática.",
      "Con un IME chino, los comandos con barra esperan a que termine la composición y conservan el borrador para evitar insertar una barra duplicada.",
      "Los prompts regenerados mantienen su posición después de la respuesta más reciente cuando su archivo se completa fuera del historial cargado.",
      "Explora el marketplace de complementos en una lista que carga más al desplazarte, ordena por recomendados, populares, recientes o nombre y consulta cuántos coinciden en cada categoría; si el centro de complementos no responde, se usa el último catálogo guardado.",
      "Cada complemento está ahora en un estante bilingüe, así que el marketplace se lee en español o chino y filtra por la misma categoría.",
      "Los detalles del complemento muestran ahora el editor, el readme y las notas de seguridad del catálogo, que se perdían al leerlo.",
      "Elige GPT-6.2 Sol y GPT-6.2 Astra con OpenAI, ChatGPT, GitHub Copilot, OpenCode y las pasarelas que los publican, con sus límites y precios publicados.",
      "Los ajustes ahora se abren como un diálogo sobre la página actual, la barra lateral muestra Nueva tarea, Programadas y Mercado de plugins arriba, y una breve guía de inicio te ayuda a añadir un modelo y conocer el atajo del lanzador de plugins.",
      "Elige qué módulos de la barra lateral se muestran en Configuración → Apariencia → Módulos de la barra lateral: Nueva tarea, Programadas, Mercado de plugins, sesiones fijadas, Sesiones, Proyectos, sus botones y la versión.",
      "La sección Sesiones de la barra lateral ahora es Recientes: todas las conversaciones no fijadas, de la más nueva a la más antigua, con Cargar más; el título de la página de inicio vacía también muestra una flecha desplegable para cambiar de proyecto.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-08",
    highlights: [
      "Usa el motor de agentes Pi 1.5 y consulta los costes por turno y sesión en las vistas de uso.",
      "Mantén estables las conversaciones largas con una compresión del contexto, gestión de imágenes y ejecución de herramientas más seguras.",
      "Recupera la distribución de proyectos y los editores de tareas programadas, y guarda las configuraciones MCP en el proyecto seleccionado.",
      "Deja que el agente controle aplicaciones de escritorio mediante el uso del ordenador, con permisos explícitos y un cursor visible.",
      "Abre aplicaciones instaladas y comandos de plugins desde un único lanzador agrupado y fija las aplicaciones frecuentes.",
      "Mantén las conversaciones largas más claras plegando la actividad completada y volviendo con fluidez a los mensajes recientes mientras carga el historial anterior.",
      "Pega carpetas en el cuadro de composición como referencias y abre enlaces a directorios directamente en el gestor de archivos.",
      "Elige modelos en un selector rediseñado de dos paneles con acceso directo a los ajustes del proveedor.",
      "Dirige una solicitud a un subagente concreto con una mención @agent.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-10-24",
    highlights: [
      "Copia diagramas Mermaid como texto SVG o expórtalos como archivos SVG independientes, también desde las vistas previas de README.",
      "Consulta cuánto cuesta cada turno y la conversación completa en el inspector de contexto y la cápsula de uso del turno, con el uso de suscripción separado del gasto por uso.",
      "Usa tu propio vídeo como animación de inicio: coloca uno en la carpeta «startup» y la interfaz aparece con un fundido al terminar.",
      "Los plugins pueden listar los proyectos guardados y sus carpetas sin cambiar la sesión activa.",
      "El motor Pi 1.3.0 mejora la validación de llamadas a herramientas y la reproducción segura del historial.",
      "Activa las visualizaciones en línea opcionales en Ajustes → IA para ver tarjetas interactivas aisladas dentro de las conversaciones.",
      "Las páginas del navegador de cada sesión siguen disponibles al ocultar el panel, cambiar de sesión o recargar la interfaz.",
      "Elige modos de visualización, despliega la actividad de cada turno de forma consistente y consulta su uso de tokens.",
      "Consulta la ruta del proyecto sobre la conversación y cambia el título sin salir de ella.",
      "El panel de tareas permanece contraído al cambiar de sesión; el rango de lectura de conversaciones largas se restaura sin otra acción de carga.",
      "Se conservan los ajustes explícitos de razonamiento y se envía correctamente su intensidad a los endpoints oficiales de DeepSeek.",
      "Los plugins instalados aparecen como tarjetas en una cuadrícula autoajustable, cada una con una acción clara y su estado de confianza, actualización y alcance a la vista.",
      "Lee valoraciones y reseñas públicas de los plugins del mercado y abre el centro de plugins para escribir una: la aplicación de escritorio nunca inicia sesión.",
      "Los comandos Bash largos continúan como tareas en segundo plano cuando termina el turno, y puedes consultar su salida después.",
      "Las conversaciones paralelas de un proyecto se ejecutan en worktrees de Git independientes.",
      "Mantén la lista Todo junto al cuadro de composición y amplíala cuando necesites verla completa.",
      "Solo se ven las tareas en segundo plano que inició la sesión actual, y al borrar la sesión sus tareas también se detienen.",
      "La lista Todo y las tareas en segundo plano comparten un mismo panel sobre el cuadro de composición, con pestañas, un contador de tareas nuevas y un único control para contraer.",
      "Localiza el paso que se está ejecutando: una banda de luz recorre su texto, y las filas completadas quedan como texto tachado sin más.",
      "Los comandos Bash y el razonamiento aparecen en filas separadas de la conversación.",
      "Los encabezados de proyecto muestran la actividad en curso incluso al contraerlos; puedes configurar por separado el contador y la barra.",
      "Copia detalles de proyectos y sesiones desde los submenús contextuales de la barra lateral.",
      "Localiza archivos por su ruta relativa completa en las sugerencias de @.",
      "Al volver a una conversación larga, regresas a la misma posición de lectura.",
      "Vuelve a abrir proyectos archivados desde la barra lateral.",
      "Abre artefactos HTML locales dentro de la sesión que los creó.",
      "Desplázate por tablas Markdown anchas sin alterar el diseño de la conversación.",
      "Las conversaciones siguen funcionando si una herramienta devuelve una imagen demasiado grande.",
    ],
  },
  {
    "version": "0.20.1",
    "date": "2026-10-13",
    "highlights": [
      "Configura endpoints personalizados sin una clave API; en ese modo las solicitudes no envían credenciales.",
      "Abre archivos locales fuera de una carpeta de proyecto en el navegador integrado; las páginas web siguen limitadas a los archivos del proyecto.",
      "Consulta por separado la espera del proveedor, la respuesta transmitida del modelo y el tiempo de las herramientas principales, con totales y porcentajes.",
      "Tras detener un turno, el siguiente espera a que termine el anterior para evitar que el trabajo se solape.",
      "El ZIP portátil de Windows ahora incluye el canal de actualización para que las copias instaladas detecten y descarguen actualizaciones.",
      "Los plugins pueden consultar los modos de redirección que admite fetch y elegir inspeccionar o rechazar una redirección sin seguirla; las llamadas fetch existentes siguen redirigiendo de forma predeterminada.",
      "Las estimaciones de compactación de textos largos y de velocidad de respuesta del modelo son más precisas; los flujos interrumpidos conservan la alternativa actual.",
      "La selección de texto se mantiene continua al atravesar superposiciones emergentes.",
      "Los menús de proyecto siguen visibles al abrirlos desde filas cerca de la parte inferior de la barra lateral.",
      "Windows mantiene el bloqueo del instalador mientras elimina copias de seguridad antiguas.",
    ],
  },
  {
    "version": "0.19.1",
    "date": "2026-10-13",
    "highlights": [
      "Al volver al modo personalizado, se restaura la dirección del proxy guardada aunque el borrador actual esté vacío o no sea válido.",
      "Las acciones del navegador vencen y se recuperan cuando una página deja de responder, en vez de quedarse esperando indefinidamente.",
    ],
  },
  {
    "version": "0.19.0",
    "date": "2026-10-13",
    "highlights": [
      "Crea proyectos SSH desde Inicio, explora carpetas remotas en un diálogo aparte y elige una identidad SSH para cada host.",
      "Añade o quita carpetas compatibles de un proyecto sin mover los chats existentes de su espacio de trabajo.",
      "Sincroniza los ajustes elegidos entre dispositivos y mantén las listas de proyectos locales en cada uno.",
      "Los Hosts remotos emparejados se actualizan a la versión actual del escritorio mediante la instalación SSH verificada y se reconectan en el mismo lugar.",
      "Activa o desactiva las Skills integradas desde Ajustes y restaura las opciones incluidas con la aplicación.",
      "La tarjeta de actualización muestra el progreso de descarga y permite cancelarla o volver a intentarlo.",
      "La configuración personalizada del proxy se conserva al cambiar de modo de red.",
      "Al eliminar un mensaje se conservan la salida de IA en curso y los demás mensajes de la conversación.",
      "Las capturas de pantalla del navegador se recuperan si se bloquean, sin dejar la página atascada.",
      "El catálogo de modelos integrado se actualizó con nuevos modelos y capacidades vigentes.",
      "AskTool tiene un límite de longitud claro; las preguntas demasiado largas se rechazan antes de abrir la tarjeta.",
    ],
  },
  {
    "version": "0.18.0",
    "date": "2026-10-09",
    "highlights": [
      "Crea y nombra proyectos SSH desde Inicio, elige carpetas en un diálogo separado y conserva las solicitudes y credenciales del modelo en tu equipo.",
      "Configura el clasificador Jev de TypeSafe desde Añadir servicio y verifica la clave API antes de guardarla.",
      "La sincronización en la nube ya está disponible en los ajustes de la versión empaquetada y se marca como experimental. Las listas de proyectos permanecen en cada dispositivo.",
      "Añade desde Añadir servicio proveedores de plugins con clave API, descripciones localizadas y detección de modelos tras configurarlos.",
      "Las acciones autorizadas de plugins pueden transformar el borrador del Composer y deshacer el cambio; la mejora de prompts ahora es un plugin opcional.",
      "Los detalles de las herramientas permanecen contraídos hasta que los abras, para mantener visible la respuesta completa.",
      "Consulta preguntas y respuestas anteriores de AskTool en una tarjeta clara de preguntas y respuestas.",
      "Genera títulos de sesión con un plugin opcional; el primer mensaje sigue como alternativa y los cambios manuales tienen prioridad.",
      "Abre enlaces locales a archivos Markdown desde el chat en el Administrador de archivos integrado, incluidos enlaces relativos y referencias a líneas.",
      "La lista de modelos del Composer ahora muestra los límites de contexto configurados.",
      "Los plugins pueden inspeccionar o rechazar redirecciones de red; las llamadas fetch existentes siguen las redirecciones de forma predeterminada.",
      "Detén un subagente en ejecución desde su tarjeta o panel de detalles, o todos los de la sesión actual, sin detener al coordinador.",
      "Consulta la duración total de la sesión, el tiempo acumulado de respuesta del modelo y su proporción en el panel de uso del contexto.",
      "Un Host remoto emparejado que se queda atrás respecto a la versión de escritorio ahora se actualiza mediante la misma instalación SSH verificada y se vuelve a emparejar en el mismo lugar, en lugar de solo pedirle que lo actualice.",
    ],
  },
  {
    "version": "0.17.0",
    "date": "2026-10-07",
    "highlights": [
      "Adjunta imágenes en línea mientras escribes y previsualiza las imágenes enviadas dentro de la conversación.",
      "Las referencias a conversaciones se muestran como etiquetas legibles y abren directamente la sesión enlazada.",
      "Elige qué servidores MCP y herramientas puede usar cada mensaje.",
      "Vuelve rápidamente a los modelos recientes desde el selector.",
      "Genera y edita imágenes con tu cuenta de ChatGPT iniciada.",
      "Los proveedores de plugins ahora pueden autenticar cuentas mediante OAuth.",
      "Usa comandos de barra con espacio de nombres para encontrar el Skill que necesitas.",
      "Expande la lista de tareas Todo para revisar todos los elementos de una lista.",
      "Importa modelos, Skills y servidores MCP desde sus páginas de Ajustes correspondientes.",
      "Las solicitudes a proveedores y mercados respetan el proxy del sistema.",
      "El contenido extenso de las herramientas se muestra por páginas y las transcripciones se actualizan más rápido para mantener la fluidez.",
      "Si un panel de plugin nunca termina de cargar, ahora muestra un error claro.",
    ],
  },
  {
    "version": "0.16.1",
    "date": "2026-10-04",
    "highlights": [
      "Elige una ubicación personalizada de datos en Ajustes, sigue una migración en frío verificada y limpia solo las cachés que se pueden reconstruir.",
      "Las tareas programadas pueden ejecutarse por intervalos: cada 5 minutos hasta 24 horas, contados desde que la tarea se activó.",
      "La página de tareas programadas empareja la lista de tareas con la tarea seleccionada: su último resultado, la próxima ejecución, la instrucción y el historial de ejecuciones.",
      "La conversación de una ejecución tiene una fila de vuelta a su tarea y a su ejecución, y cada tarea decide si una ejecución abre una conversación nueva o continúa una existente.",
      "Pega un enlace pi-desktop://session/<id> en el Composer para pasar una conversación a otro turno.",
      "Abre referencias de archivo path:line desde el chat, el panel de trabajo y el administrador de archivos incluido, y salta directamente a esa línea.",
      "El código en línea que apunta a una ruta de archivo real ahora es un enlace en el que puedes hacer clic; el resto del código en línea y los bloques de código siguen siendo texto simple.",
      "Cada servidor MCP puede definir su propio tiempo de espera de conexión (1–600 segundos), y borrarlo restaura el valor predeterminado.",
      "Las lecturas devuelven archivos PNG, JPEG, GIF y WebP como imágenes, y los resultados de imagen de herramientas MCP y de plugins llegan a los modelos de visión como bloques de imagen.",
      "Los límites y capacidades de los modelos del chat ahora vienen de models.dev, y una ventana de contexto que fijaste tú ya no se sobrescribe.",
      "La compactación automática conserva su estado autorizado: que falte un espacio de trabajo del plan ya no termina el turno.",
      "El tiempo de ejecución del agente pasa a la línea Pi 1.0.1 y mantiene el comportamiento de proveedores, OAuth y extensiones de confianza.",
      "Las herramientas MCP definidas por el usuario ahora piden aprobación en los modos Ask y Accept-edits; Auto sigue ejecutándolas sin preguntar.",
      "Las sesiones largas siguen siendo utilizables por clientes MCP externos: la lectura de la sesión acota sus metadatos de compactación en lugar de truncar la respuesta.",
      "Las conversaciones largas siguen fluidas mientras se transmiten las respuestas, sin saltos verticales y sin una línea de cursor perdida dentro de listas anidadas.",
      "Las copias o respaldos de un archivo de sesión ya no aparecen como una segunda conversación.",
      "Eliminar un proyecto dentro de un grupo de varias carpetas y desvincular una carpeta que aún tiene chats ahora funcionan de forma segura.",
      "Seleccionar una carpeta que pertenece a un grupo de proyectos cerrado reabre ese grupo en lugar de crear un duplicado.",
      "Hacer clic en una marca del esquema de la conversación se desplaza a ese turno en lugar de volver al final.",
      "Un prompt enviado justo antes de cambiar de sesión ya no aparece dos veces cuando vuelves.",
      "Las tarjetas de pregunta son compactas y se resuelven a través del host: las respuestas llegan al agente, el botón de enviar se recupera y una tarjeta respondida no vuelve.",
      "Las vistas de plugins acopladas, como el navegador y el administrador de archivos, se ocultan mientras hay diálogos de proyecto o avisos de extensión abiertos, y los plugins lanzados desde el Dock vuelven a encontrar npm.",
      "Descartar un aviso de actualización se recuerda y cancela la descarga de esa versión, así que no puede instalarse al salir.",
      "Las transcripciones de ejecuciones programadas quedan fuera de la lista de sesiones, del cambiador rápido y de la bandeja.",
      "Los modelos retirados o revocados quedan fuera del panel de servicio activo, mientras tus vinculaciones y anulaciones guardadas siguen siendo editables.",
      "Las herramientas bajo demanda siguen disponibles durante toda la sesión, y las declaraciones de herramientas se envían una vez por cuenta para que las búsquedas de herramientas dejen de invalidar el prefijo de la solicitud.",
      "Se corrigió una ventana negra al iniciar causada por chunks compartidos que resolvían la raíz de la aplicación un nivel de más.",
      "Las dependencias de producción ahora resuelven versiones parcheadas de brace-expansion y js-yaml.",
    ],
  },

  {
    "version": "0.16.0",
    "date": "2026-10-02",
    "highlights": [
      "Live Voice ya está disponible para todos y las llamadas comienzan en la conversación actual.",
      "Nueva lista de tareas por conversación que conserva su estado autorizado aunque se reinicie el servicio local.",
      "Los avisos puntuales ahora aparecen en la pila de toasts compartida en lugar de diálogos bloqueantes.",
      "Las listas de modelos siguen los metadatos oficiales del proveedor para que los servicios relay y los nombres de modelo sean correctos.",
      "Acopla la barra de llamadas de Live Voice como widget de escritorio y responde por voz a la pregunta abierta de la conversación vinculada.",
      "Una llamada de Live Voice vinculada a una conversación de trabajo muestra la pregunta, el permiso o el plan que espera, con una acción que abre esa conversación.",
      "Los plugins pueden ocupar siete espacios de UI finalizados y dibujar sus propios diálogos por capas.",
      "Los plugins pueden leer y reescribir el borrador del Composer y solicitar acceso de red a cualquier host durante la instalación.",
      "Cancelar una extensión de confianza retira sus comandos del SDK, actualizaciones de herramientas, subprocesos y prompts en cola; los manejadores de inicio, apagado y notificaciones ahora tienen esperas acotadas.",
      "La salida grande de los subagentes se vuelca a disco y se muestran sugerencias para continuar en lugar de fallar el turno.",
      "Reanudar un subagente ya no toma la vinculación de modelo privada de otra definición, y los permisos de delegación revocados se aplican en el siguiente turno.",
      "Las tarjetas de topología de los subagentes y sus filas de procesos en vivo ahora siguen el ancho de la conversación principal.",
      "Los modelos Claude en una cuenta de GitHub Copilot se autentican con un token Bearer en lugar de fallar por falta de la cabecera Authorization.",
      "Las filas de proveedor de Google Gemini vuelven a enviar solicitudes (issue #1072).",
      "Al eliminar un proveedor se elimina también la generación de imágenes predeterminada vinculada a él.",
      "Los modelos OpenAI Codex OAuth pueden activar la búsqueda web nativa alojada por el proveedor.",
      "La búsqueda web alojada tiene un contrato completo de replay y estimación, y las conversaciones escritas antes del cambio de contrato siguen siendo utilizables.",
      "La compactación vuelve a funcionar en una pasarela que conecta con un backend de Codex.",
      "Copia tablas Markdown individuales, descárgalas como CSV o expándelas para leerlas.",
      "Abre las referencias a archivos del chat con rutas completas dentro de las raíces de proyecto, y mantén los enlaces de los mensajes de usuario seleccionables y copiables.",
      "El control de razonamiento del Composer se desliza con suavidad a los niveles elegidos con clic o teclado, sigue el arrastre y ahora pinta de forma coherente su pista rellena y los resaltados al pasar el cursor.",
      "Mantén ágiles las conversaciones largas durante el streaming y libera cada espacio de solicitud del host dentro de un límite de tiempo.",
      "Mantén fiables las conexiones MCP: las respuestas streamable-HTTP llegan antes de que se cierre el flujo SSE, y las rutas del emisor OAuth y los ámbitos de recursos se conservan.",
      "Acepta la antigua forma de herramienta old_string/new_string que los modelos más antiguos siguen enviando a Edit.",
      "Reduce el mínimo de la ventana a 800×560, limitado al área de trabajo, y elimina el borde sin marco de Windows.",
      "Recargar el renderer conserva las tarjetas de aprobación y pregunta pendientes de una conversación.",
    ],
  },

  {
    "version": "0.15.10",
    "date": "2026-09-28",
    "highlights": [
      "Los plugins del mercado aparecen ahora en orden aleatorio en lugar de alfabético.",
    ],
  },

  {
    "version": "0.15.9",
    "date": "2026-09-27",
    "highlights": [
      "Elimina los archivos obsoletos de ayuda de primer inicio de los paquetes DMG y ZIP de macOS.",
    ],
  },

  {
    "version": "0.15.6",
    "date": "2026-09-23",
    "highlights": [
      "Activa la búsqueda nativa en los servicios existentes de DeepSeek, xAI y OpenAI sin cambiar su configuración de conexión.",
      "Añade compatibilidad con GPT-6 Astra, Sol y Luna en los catálogos de modelos de OpenAI y ChatGPT/Codex.",
    ],
  },

  {
    "version": "0.15.5",
    "date": "2026-09-23",
    "highlights": [
      "Añade compatibilidad con GPT-6 Astra, Sol y Luna en los catálogos de modelos de OpenAI y ChatGPT/Codex.",
    ],
  },

  {
    "version": "0.15.2",
    "date": "2026-09-21",
    "highlights": [
      "Genera y edita imágenes en el chat, elige un modelo y crea lotes con la habilidad integrada imagegen.",
      "La actividad de herramientas sigue el ancho de la conversación y contiene correctamente las etiquetas largas.",
      "Los archivos adjuntos pegados se conservan aunque el pegado termine después de cambiar de sesión.",
      "El modelo predeterminado seleccionado se conserva al editar proveedores y se aplica un respaldo seguro si se elimina.",
      "Las secciones anidadas de pensamiento y actividad de herramientas son más fáciles de leer, recorrer y recuperar.",
      "Mejora los diseños del Composer, los controles de razonamiento y la coherencia de temas del espacio de trabajo.",
      "Añade un interruptor opcional en Ajustes para reintentar fallos de red y temporales del proveedor hasta que tengan éxito.",
    ],
  },

  {
    "version": "0.15.1",
    "date": "2026-09-19",
    "highlights": [
      "Empareja y gestiona hosts remotos por SSH desde Ajustes, con inicio de sesión por contraseña, instalación y reconexión al arrancar.",
      "Configura la mejora de prompts (plantilla, modelo y razonamiento) en la tarjeta de ajustes de IA.",
      "Arrastra los modelos seleccionados para reordenarlos, y añade un nivel «omitir pensamiento» que no envía anulación al proveedor.",
      "Redimensiona o contrae la barra lateral, y restaura el ancho predeterminado de barra o panel con un doble clic.",
      "Gestiona proyectos en un archivo agrupado con inspector, e importa cada tipo desde su propio banco de trabajo.",
      "Escanea e importa en lote skills y servidores MCP de otras herramientas de agente.",
      "El extra de la barra de menús de macOS usa un status item nativo, con atajos de sesión acotados en la bandeja.",
      "Las compilaciones oficiales de macOS van firmadas y notarizadas, con actualizaciones in-app.",
      "La DMG firmada de macOS instala con dos iconos; la nota de apertura sin firmar queda solo en el ZIP.",
      "Review se abre solo cuando lo pides, y al abrir una sesión aterrizas en el último turno.",
      "Recupera una cola de envío atascada e ignora orígenes de steering falsificados.",
    ],
  },

  {
    "version": "0.15.0",
    "date": "2026-09-17",
    "highlights": [
      "Reordena, edita, bloquea y promociona prompts en cola para que un mensaje posterior se ejecute a continuación.",
      "Clona un repositorio git desde el diálogo de crear proyecto.",
      "Arrastra el ancho del contenido de la conversación dentro de la columna de chat.",
      "Los fallos de instalación del mercado de skills muestran un reintento en lugar de un botón inerte.",
      "Los proveedores declarados por plugins aparecen como filas nativas, con claves API y agentes personalizados de confianza.",
      "Los plugins pueden pedir conexiones en tiempo real, atajos globales, permisos de capacidad y un canal oficial con copias de seguridad.",
      "Los plugins pueden registrar variables de tema, recursos de tema y un widget flotante transparente.",
      "Elimina un proyecto junto con las sesiones que le pertenecen, tras una segunda confirmación.",
      "Los subagentes tienen una lista ordenada de modelos de respaldo, se pueden reanudar desde la misma tarjeta Task, y los builtins se activan en Ajustes.",
      "Las referencias de archivo en filas de herramientas abren la vista correcta, expandir detalles mantiene la lectura, y el hover de Plan es una placa opaca.",
    ],
  },

  {
    "version": "0.14.9",
    "date": "2026-09-17",
    "highlights": [
      "Reordena, edita, bloquea y promociona prompts en cola para que un mensaje posterior se ejecute a continuación.",
      "Clona un repositorio git desde el diálogo de crear proyecto.",
      "Arrastra el ancho del contenido de la conversación dentro de la columna de chat.",
      "Los fallos de instalación del mercado de skills muestran un reintento en lugar de un botón inerte.",
      "Los proveedores declarados por plugins aparecen como filas nativas, con claves API y agentes personalizados de confianza.",
      "Los plugins pueden pedir conexiones en tiempo real, atajos globales, permisos de capacidad y un canal oficial con copias de seguridad.",
      "Los plugins pueden registrar variables de tema, recursos de tema y un widget flotante transparente.",
      "Elimina un proyecto junto con las sesiones que le pertenecen, tras una segunda confirmación.",
      "Los subagentes tienen una lista ordenada de modelos de respaldo, y los builtins incluidos se pueden activar en Ajustes.",
      "Las referencias de archivo en filas de herramientas abren la vista correcta, expandir detalles mantiene la lectura, y el hover de Plan es una placa opaca.",
    ],
  },


  {
    "version": "0.14.8",
    "date": "2026-09-14",
    "highlights": [
      "Explora e instala servidores MCP del registro oficial y de fuentes configuradas por el usuario en el mercado MCP.",
      "Explora e instala skills de catálogos curados y GitHub en el mercado de Skills, con HTTPS público y límites de tamaño.",
      "Incluye la vista de archivos como el plugin File Manager integrado, y permite que un plugin empaquetado conserve una actualización del marketplace.",
      "Añade un modo de vista previa del panel de trabajo, eleva el suelo de la columna de chat a 450px y prioriza MainChat en el diseño de tres columnas.",
      "Descubre sesiones independientes, envía mensajes de colaboración del host y abre enlaces de colaboración.",
      "Los subagentes pueden heredar las herramientas del padre, los builtins incluidos aparecen en Ajustes, se añade un builtin de diseñador de UI y el estado de creación es distinto.",
      "Dirige un turno activo con Alt+Enter y expande archivos de texto pegados en el compositor para editarlos.",
      "Rediseña la creación de proyectos con espacios de trabajo de varias carpetas, memoria del proyecto y un editor visual de memoria.",
      "Instala dependencias y skills declaradas de paquetes pi importados detrás de un límite de seguridad del host.",
      "Añade chips predefinidos para la ventana de contexto y la salida máxima, muestra rangos de líneas de Read en los chips de herramientas y mantiene el contexto recuperable tras una compactación fallida.",
    ],
  },
  {
    "version": "0.14.6",
    "date": "2026-09-10",
    "highlights": [
      "Avisa cuando esta versión es más antigua que tus datos locales o es la versión Intel en Apple Silicon, en lugar de fallar en silencio.",
      "Añade un plano de control de escritorio MCP local; los plugins revisados controlan el escritorio solo tras consentimiento nativo.",
      "Añade plantillas de subagentes, un selector de modelos acotado por proveedor y el nivel de razonamiento efectivo en las tarjetas de delegación.",
      "Asigna alias a modelos configurados, copia IDs de modelo y prioriza la API propia del modelo sobre el estilo del proveedor.",
      "Sustituye la coincidencia textual de Edit por operaciones ancladas a líneas, con guía de recuperación específica por error.",
      "Reintenta proveedores hasta diez veces con cuenta atrás visible y recupera turnos autónomos de solo progreso.",
      "Rediseña el instalador de macOS, añade un exe portátil para Windows y un paquete RPM para Linux, y restaura los iconos de bandeja y dock de GNOME.",
      "Copia IDs de conversación y abre carpetas de sesión desde la barra lateral, con tooltips localizados en acciones de solo icono.",
      "Muestra el estado del proceso en vivo y los intervalos de silencio en la fila de actividad, y añade un conmutador fijo del panel de trabajo.",
      "Aplica reglas de ignorado del espacio de trabajo, resuelve enlaces simbólicos colgantes y revalida la salida de red de plugins en cada redirección.",
      "Respeta reglas de omisión de proxy, conserva glifos de uso privado pegados y carga vistas previas sin bloquear el editor.",
    ],
  },
  {
    "version": "0.14.5",
    "date": "2026-09-09",
    "highlights": [
      "Identifique cada DMG y ZIP de macOS con su arquitectura nativa arm64 o x64."
    ]
  },
  {
    "version": "0.14.4",
    "date": "2026-09-09",
    "highlights": [
      "Añada lecturas por rangos acotadas para archivos grandes y permisos de archivos vinculados a gestos reales de arrastrar y soltar para los complementos.",
      "Convierta la firma y notarización de macOS en una opción explícita e incluya instrucciones para abrir compilaciones sin firmar de confianza."
    ]
  },
  {
    "version": "0.14.3",
    "date": "2026-09-09",
    "highlights": [
      "Identifique claramente las descargas de macOS para Intel para que la arquitectura del instalador sea evidente."
    ]
  },
  {
    "version": "0.14.2",
    "date": "2026-09-08",
    "highlights": [
      "Añada un inspector de uso del contexto que siga al modelo seleccionado y muestre indicaciones de compactación.",
      "Mejore la configuración de proveedores y modelos con selección buscable, acciones masivas y errores de obtención más claros.",
      "Resuma automáticamente los títulos de las sesiones y permita usar nombres de proyecto persistentes.",
      "Rediseñe el panel lateral de subagentes con estado en vivo, burbujas de tareas compactas, identidad del modelo y navegación a la salida más reciente.",
      "Envíe notificaciones nativas para preguntas y aprobaciones interactivas, manteniendo las finalizaciones normales fuera de la bandeja.",
      "Añada la localización de interfaz en coreano y mejore los ajustes localizados, el historial del portapapeles y los enlaces seguros.",
    ]
  },
  {
    "version": "0.14.1",
    "date": "2026-09-08",
    "highlights": [
      "Haga que la delegación de subagentes herede el modelo principal cuando no haya un modelo de delegación configurado.",
      "Evite que los IDs del modelo principal repetidos se rechacen por error como modelos de delegación no disponibles.",
    ]
  },
  {
    "version": "0.14.0",
    "date": "2026-09-08",
    "highlights": [
      "Configure proxies HTTP salientes por proveedor, con validación y gestión clara de credenciales SOCKS4 no compatibles.",
      "Importe perfiles de proveedores y configuraciones de modelos desde CC Switch y almacenes locales de agentes.",
      "Añada encabezados HTTP personalizados y User-Agent por proveedor, además de un preset de MiniMax y errores de obtención de modelos más claros.",
      "Adjunte archivos desde el selector unificado, con copias en el espacio temporal de la sesión y compatibilidad con imágenes integradas.",
      "Añada las interfaces en chino tradicional, alemán, español y francés, junto con ajustes de apariencia y proveedores que se pueden buscar.",
      "Ajuste de forma coherente los tamaños de lectura, la tipografía y los iconos, y muestre el modelo del subagente seleccionado en las tarjetas de delegación.",
    ]
  },
  {
    "version": "0.13.11",
    "date": "2026-09-07",
    "highlights": [
      "Permita que los complementos enumeren modelos, lean el contexto de la sesión en curso y soliciten finalizaciones propiedad del host sin recibir credenciales."
    ]
  },
  {
    "version": "0.13.10",
    "date": "2026-09-07",
    "highlights": [
      "Confirme antes de salir (Cmd+Q, bandeja o menú) para evitar la pérdida accidental de datos."
    ]
  },
  {
    "version": "0.13.9",
    "date": "2026-09-06",
    "highlights": [
      "Aumento de versión para la infraestructura de lanzamiento."
    ]
  },
  {
    "version": "0.13.8",
    "date": "2026-09-06",
    "highlights": [
      "Busque y obtenga una vista previa de los archivos del proyecto, incluidas las imágenes, luego ábralos con la aplicación predeterminada desde una página de visor dedicada.",
      "Ejecute el navegador del panel de trabajo como un complemento incluido, con el mismo aislamiento que otras vistas de complementos.",
      "Mantenga @ chips de archivo después de Enter y presione el chip de modo mientras planifica.",
      "Abra solo http(s) y enlaces de correo desde el chat, complementos y vistas previas."
    ]
  },
  {
    "version": "0.13.7",
    "date": "2026-09-06",
    "highlights": [
      "Mantenga las respuestas de IA completadas después del reinicio, en lugar de mostrar solo los mensajes del usuario.",
      "Mantenga los subagentes en segundo plano ejecutándose hasta que usted los detenga o el padre los detenga.",
      "Deje que el agente elija un tiempo de espera de Bash de hasta seis horas para que los trabajos largos no finalicen a los 60 segundos."
    ]
  },
  {
    "version": "0.13.6",
    "date": "2026-09-06",
    "highlights": [
      "Mantenga los mensajes de usuario de archivos pegados con el tamaño adecuado a su contenido en lugar de extenderse a lo largo del hilo."
    ]
  },
  {
    "version": "0.13.5",
    "date": "2026-09-06",
    "highlights": [
      "Elimine el intermediario A2A y las herramientas de conversación entre pares.",
      "Se corrigieron las pruebas de tiempo de ejecución del agente que fallaron después de la eliminación de A2A."
    ]
  },
  {
    "version": "0.13.4",
    "date": "2026-09-05",
    "highlights": [
      "Agregue turco y un selector de idioma con capacidad de búsqueda en Configuración → General.",
      "Haga que el tema sea un idioma similar al selector con capacidad de búsqueda, incluidos los temas de complementos.",
      "Aplana la lista de servicios de agregar proveedores, agrega Xiaomi, Zhipu y Z.AI y haz que el servicio se pueda buscar.",
      "Informar un problema desde Configuración → Información con la versión y el sistema operativo ya completos.",
      "Sigue transmitiendo los turnos de conversación en orden cronológico cuando se fusiona la transcripción en vivo."
    ]
  },
  {
    "version": "0.13.3",
    "date": "2026-09-05",
    "highlights": [
      "Abra una nueva tarea en un destino vacío inmediatamente, sin mantener la transcripción anterior en la pantalla.",
      "Trate una ventana de lectura llena como completa y conserve el chip truncado para los cortes reales.",
      "Mantenga los turnos de conversación posteriores al cambiar las variantes de regeneración, en lugar de restaurar un archivo obsoleto."
    ]
  },
  {
    "version": "0.13.2",
    "date": "2026-09-05",
    "highlights": [
      "Conserva los borradores del compositor no enviados, incluidos los chips de archivos, cuando la entrada se vuelve a montar o la ventana está oculta.",
      "Inicie nuevas sesiones en el nivel de pensamiento predeterminado del enlace del modelo en lugar de utilizar siempre el más fuerte.",
      "Mantenga las ejecuciones de subagente expandidas desplazadas hasta el resultado más reciente, con un control de salto al último después de desplazarse hacia arriba.",
      "Mantenga disponible el menú de nivel de pensamiento al fijar un nivel mientras se ejecuta un turno.",
      "Mantenga los campos de agregar proveedor completamente visibles y enfocados en una ventana estrecha.",
      "Haga coincidir el inicio de macOS con el cristal de la barra lateral para que la ventana ya no muestre un panel opaco."
    ]
  },
  {
    "version": "0.13.1",
    "date": "2026-09-05",
    "highlights": [
      "Inserte chips de adjuntos atómicos en la línea de entrada del compositor, con una altura predeterminada de tres líneas.",
      "Controle las respuestas en streaming para que sobrevivan al abandono, la pérdida del sidecar y la parada sin volver a escribir la transcripción.",
      "Ocultar las finalizaciones exitosas de la bandeja de entrada de notificaciones.",
      "Elimine los bordes y divisores de flujo entrante y muestre las barras de desplazamiento solo al pasar el mouse o mientras se desplaza.",
      "Juega mascotas GIF claras y oscuras en la pantalla de inicio vacía."
    ]
  },
  {
    "version": "0.13.0",
    "date": "2026-09-04",
    "highlights": [
      "Agregue una tarjeta flotante enriquecida en las filas de la sesión de la barra lateral que muestre el espacio de trabajo, la rama y la hora de actualización.",
      "Cambie la barra lateral de macOS al material vibrante debajo de la ventana para obtener una mayor profundidad del vidrio.",
      "Retire la unión de la barra lateral de macOS para obtener un borde de vidrio sin bordes.",
      "Juega con mascotas saludando de ocho cuadros de temas específicos en la pantalla de inicio vacía.",
      "Se corrigió un bloqueo de la barra lateral en el primer renderizado causado por una variable con referencia directa."
    ]
  },
  {
    "version": "0.12.4",
    "date": "2026-09-04",
    "highlights": [
      "Mantenga el panel de trabajo derecho dentro de la ventana de la aplicación para que MainChat vuelva a fluir como la barra lateral izquierda.",
      "Cambie el tamaño del panel de trabajo desde su divisor interior con controles de puntero o teclado mientras conserva los límites de la ventana.",
      "Deduplicar lecturas de transcripciones paginadas durante el cambio de sesión para una navegación más fluida.",
      "Agregue un tratamiento de superficie de barra lateral nativo de macOS sin cambiar el comportamiento de diseño de la barra lateral."
    ]
  },
  {
    "version": "0.12.3",
    "date": "2026-09-03",
    "highlights": [
      "Muestra el uso del contexto en comparación con la ventana de contexto publicada del modelo seleccionado.",
      "Mantenga los límites de contexto específicos del modelo consistentes en la configuración del proveedor, el Composer y el tiempo de ejecución.",
      "Mantenga estable la guía contextual de Composer mientras cambia de modelo y durante los giros activos."
    ]
  },
  {
    "version": "0.12.2",
    "date": "2026-09-03",
    "highlights": [
      "Se corrigió la fila de mensajes del usuario que aparece antes de que se complete el viaje de ida y vuelta del host.",
      "Borre el borrador antes de enviarlo para evitar contenido obsoleto.",
      "Coloque transcripciones largas bajo un velo esquelético para una representación más suave."
    ]
  },
  {
    "version": "0.12.1",
    "date": "2026-09-03",
    "highlights": [
      "Mantenga disponibles los modelos habilitados para la delegación de subagente después de guardar la configuración del proveedor y reiniciar la aplicación.",
      "Mantenga visibles las respuestas en vivo al reabrir sesiones."
    ]
  },
  {
    "version": "0.12.0",
    "date": "2026-09-02",
    "highlights": [
      "Coordine subagentes simultáneos a través del protocolo Agent2Agent (A2A): descubra pares en ejecución como tarjetas de agente, intercambie tareas duraderas y mensajes escritos, y transmita actualizaciones de tareas, reemplazando los mensajes de pares en proceso anteriores."
    ]
  },
  {
    "version": "0.11.4",
    "date": "2026-09-01",
    "highlights": [
      "Publique instaladores nativos de macOS Intel DMG y ZIP junto con las compilaciones de Apple Silicon.",
      "Mantenga las fuentes de actualización de macOS unificadas en ambas arquitecturas nativas."
    ]
  },
  {
    "version": "0.11.3",
    "date": "2026-08-31",
    "highlights": [
      "Asigne a cada subagente su propio modelo de un catálogo de delegación o déjelo heredar la selección de la conversación principal.",
      "Permita que los subagentes simultáneos se envíen mensajes entre sí con mensajes entre pares encadenados y filtrados por temas.",
      "Organice mesas redondas estructuradas en las que varios subagentes debatan un tema en rondas y resuma el resultado.",
      "Mantenga los controles de configuración del modelo (casilla de verificación de delegación, sección de modelo personalizado y tamaños de fuente) armonizados en todos los paneles.",
      "Reemplace el texto de la sugerencia de delegación con un icono de información sobre herramientas más limpio."
    ]
  },
  {
    "version": "0.11.2",
    "date": "2026-08-31",
    "highlights": [
      "Cambie entre conversaciones recientes sin que el área de chat parpadee: cada una mantiene su propio panel y reaparece exactamente como lo dejó, incluida la posición de desplazamiento.",
      "Regrese a una conversación en la que se había desplazado hacia arriba y regrese a ese lugar, mientras una sesión abierta por primera vez aún comienza en su turno más reciente.",
      "Sigue leyendo la conversación actual mientras se carga una nueva, en lugar de ver la transcripción atenuada.",
      "Vuelva a intentar un mensaje editado incluso cuando dejó el texto sin cambios.",
      "Siga trabajando en la tarea en cuestión después de una compactación automática del contexto, en lugar de que el agente seleccione una solicitud anterior."
    ]
  },
  {
    "version": "0.11.0",
    "date": "2026-08-30",
    "highlights": [
      "Configure un proveedor en un formulario basado en descubrimiento que solicite al servicio de IA sus propios modelos antes de recurrir al catálogo incluido.",
      "Elija un modelo de una lista de búsqueda que muestra insignias de capacidad y tamaño de contexto, procedente del catálogo de models.dev.",
      "Anule las capacidades de conexión y el nivel de pensamiento predeterminado por enlace de modelo y vea solo los niveles de pensamiento que publica un modelo.",
      "Lea una delegación de subagente solitaria como su propia tarjeta con filas de ciclo de vida y desplácese por una ejecución de delegado ampliada en lugar de ampliar la transcripción.",
      "Mantenga accesible el resumen de la conversación mientras el historial aún se carga y vea un esqueleto en lugar de una lista vacía mientras se cargan las sesiones.",
      "Pegue un gran bloque de texto en el compositor y haga que se derrame en un archivo de sesión, manteniendo la escritura fuera de la ruta de reflujo.",
      "Mantenga una ventana donde la soltó al arrastrar entre pantallas y mantenga la banda de la barra de título reservada en las páginas de destino de macOS.",
      "Pierda menos turnos debido a llamadas rechazadas a archivos y herramientas de búsqueda, y a un tiempo de espera de comando determinado en milisegundos."
    ]
  },
  {
    "version": "0.10.9",
    "date": "2026-08-28",
    "highlights": [
      "Administre habilidades, subagentes y servidores MCP desde un banco de trabajo de capacidades en Configuración, con filtros de nivel, búsqueda y eliminación confirmada.",
      "Mantenga legibles el banco de trabajo de capacidades y la banda superior de configuración en ambos temas, con una barra de herramientas del tamaño correcto y controles de estado vacío.",
      "Mantenga conversaciones largas con capacidad de respuesta mientras se desplaza, cambia de sesión y desplaza el cursor sobre el minimapa, sin que la transcripción salte a su lugar.",
      "Cargue cada línea de transcripción escrita por compilaciones anteriores en lugar de mostrar una sesión anterior como vacía.",
      "Corta la transcripción en el mensaje que elegiste al regenerar o reenviar una edición, y siempre incluye una sesión bifurcada en la barra lateral.",
      "Juzgue la vida del subagente según cualquier respuesta, limite los turnos de cada subagente integrado e informe que una espera vencida aún se está ejecutando en lugar de haber fallado.",
      "Vuelva a intentar una falla transitoria del proveedor hasta cuatro veces con esperas de 1/2/4/8 en un presupuesto compartido por turno e informe el intento real a mitad de camino."
    ]
  },
  {
    "version": "0.10.8",
    "date": "2026-08-26",
    "highlights": [
      "Mantenga los controles de ventana nativos de Windows aislados de las acciones del panel en todo el shell sin marco.",
      "Proporcione a los chats temporales espacios de trabajo aislados y temporales para que sus archivos permanezcan separados del trabajo del proyecto.",
      "Restaurar la mejora del mensaje en el iniciador de comandos con un ícono de modelo de bot más claro.",
      "Muestra las barras de desplazamiento de la barra lateral al pasar el mouse mientras las mantiene silenciosas en reposo."
    ]
  },
  {
    "version": "0.10.7",
    "date": "2026-08-25",
    "highlights": [
      "Mantenga los controles de envío y parada de Composer en una ranura estable para que los borradores y los giros en ejecución permanezcan alineados.",
      "Mantenga la mejora de mensajes disponible desde el iniciador de comandos sin un icono de barra de herramientas independiente.",
      "Haga que las barras de desplazamiento de la barra lateral sean más silenciosas en reposo y al mismo tiempo las mantenga visibles durante la navegación."
    ]
  },
  {
    "version": "0.10.6",
    "date": "2026-08-25",
    "highlights": [
      "Mostrar capacidades de pensamiento para el modelo exacto seleccionado en Composer, incluso antes de que se cree una nueva sesión.",
      "Inicie nuevas sesiones en el nivel publicado más sólido del modelo de razonamiento seleccionado."
    ]
  },
  {
    "version": "0.10.5",
    "date": "2026-08-25",
    "highlights": [
      "Mantenga los controles de las ventanas de Windows aislados de las acciones del panel en todo el shell sin marco.",
      "Abra carpetas y archivos de proyectos de Windows de manera confiable, incluidas las rutas con el prefijo de longitud extendida.",
      "Edite archivos CRLF sin cambiar su estilo de final de línea original."
    ]
  },
  {
    "version": "0.10.4",
    "date": "2026-08-25",
    "highlights": [
      "Muestra solo los modelos de proveedores configurados en el selector de conversaciones y mantiene los modelos guardados disponibles cuando el descubrimiento no está disponible.",
      "Mantenga opaca la banda de control de la ventana sin marco para que el contenido de la página nunca se muestre a través de los controles nativos.",
      "Mantenga estable el ancho del chat mientras el panel de trabajo esté abierto y restaure los límites de la ventana de solo chat después de que se colapse."
    ]
  },
  {
    "version": "0.10.3",
    "date": "2026-08-25",
    "highlights": [
      "Mejorar la mejora de mensajes de una sola vez para mantener intactos el borrador actual y las referencias de archivos.",
      "Mantenga las acciones de envío y detención del compositor alineadas con el borrador visible y la sesión en ejecución.",
      "Preserva los metadatos de delegación en segundo plano en los turnos de TaskWait y las recargas del renderizador.",
      "Mantenga el historial y la transcripción de las sesiones bifurcadas disponibles inmediatamente después de la bifurcación."
    ]
  },
  {
    "version": "0.10.2",
    "date": "2026-08-24",
    "highlights": [
      "Mantenga el contenido del chat y al compositor cómodamente centrados cuando la barra lateral esté colapsada.",
      "Prepare archivos adjuntos de imágenes grandes sin cargar el archivo completo en la memoria, incluso al reproducir el historial."
    ]
  },
  {
    "version": "0.10.1",
    "date": "2026-08-24",
    "highlights": [
      "Ponga en cola las indicaciones enviadas mientras una ejecución está activa y entreguelas en orden sin perder el borrador actual.",
      "Subagentes en segundo plano vinculados con tiempos de espera de inactividad y de duración total y muestran cuándo se agota el tiempo de espera de un delegado.",
      "Cargue historiales de sesiones largos en páginas delimitadas y obtenga mensajes anteriores a medida que se desplaza hacia arriba."
    ]
  },
  {
    "version": "0.10.0",
    "date": "2026-08-21",
    "highlights": [
      "Configure múltiples modelos por proveedor y cambie entre ellos directamente desde el compositor.",
      "Administre las capacidades del agente en un estudio de configuración rediseñado con menús y bloques de alcance más claros.",
      "Exponer el historial del portapapeles del host a complementos como una nueva capacidad.",
      "Mantenga las sesiones vacías duraderas para que puedan mostrarse y reutilizarse después del reinicio.",
      "Haga que el selector de modelos sea más fácil de usar con una jerarquía de proveedores más clara y un desplazamiento constante.",
      "Informe siempre el recuento total de líneas en los resultados de lectura para que los archivos grandes se puedan paginar de manera confiable.",
      "Recupere transmisiones con velocidad limitada de manera más confiable en todos los reintentos.",
      "Revela los archivos seleccionados en el administrador de archivos al abrirlos desde el panel Archivos."
    ]
  },
  {
    "version": "0.9.1",
    "date": "2026-08-20",
    "highlights": [
      "Haga que los íconos de proyectos fijados sean distintos para que sean más fáciles de reconocer en la barra lateral.",
      "Evita que la actividad del subagente permanezca bloqueada en Ejecución una vez finalizada.",
      "Alinee las páginas y paneles de complementos más estrechamente con el resto de Chrome de la aplicación.",
      "Reduzca la escritura y la latencia de envío en el compositor.",
      "Haga que las transcripciones largas se desplacen más suavemente y evite un flash al cambiar de sesión.",
      "Restaure la línea de soporte de inicio vacío y el diseño del compositor alineado en la parte inferior."
    ]
  },
  {
    "version": "0.9.0",
    "date": "2026-08-20",
    "highlights": [
      "Busque archivos de proyecto en el panel Archivos incluidos y ábralos con la aplicación predeterminada del sistema operativo.",
      "Agregue vistas aisladas aportadas por complementos al panel de trabajo y mantenga visible la procedencia del mercado y el estado de la versión retirada.",
      "Elimine el terminal interactivo incorporado mientras mantiene la salida de Bash en la conversación y los shells interactivos en el terminal externo.",
      "Reintentar los límites de tarifas del proveedor vigentes sin mensajes duplicados del asistente, luego ofrecer Continuar cuando se agote el presupuesto de reintento.",
      "Utilice un resumen de contexto compacto para ver el uso del modelo, la herramienta, el caché y la compactación de un vistazo.",
      "Enseñe los cinco comandos principales de sesión a través de sugerencias de comandos de barra diagonal localizadas en el compositor.",
      "Mantenga alineados los compositores de inicio y conversación mientras sus sugerencias de bienvenida y de comando rotan suavemente."
    ]
  },
  {
    "version": "0.8.1",
    "date": "2026-08-19",
    "highlights": [
      "Inicie sesión en varias cuentas de proveedores y elija la cuenta utilizada para cada proveedor.",
      "Utilice las capacidades de cada modelo para decidir cuándo se admiten archivos adjuntos de imágenes.",
      "Elija el esfuerzo de razonamiento directamente del compositor para los modelos que lo exponen.",
      "Mantenga una instancia de PI-Desktop por directorio de datos para evitar sesiones conflictivas.",
      "Organice las configuraciones en grupos más claros y simplifique la administración de cuentas de proveedores.",
      "Mantenga los subagentes integrados alineados con el modo de permiso de la conversación principal."
    ]
  },
  {
    "version": "0.8.0",
    "date": "2026-08-17",
    "highlights": [
      "Delegue subagentes en segundo plano y espere sus resultados sin bloquear la conversación.",
      "Aumente el límite de subagente en ejecución a 10 y aplique el alcance de permisos de cada agente al trabajo delegado.",
      "Agregue exploradores integrados y subagentes reparadores para tareas comunes en segundo plano.",
      "Pregunte una vez si cerrar la ventana debe minimizarse en la bandeja o salir, luego recuerde la elección.",
      "Permita que los paneles de complementos sigan el idioma y el modo de color de la aplicación.",
      "Vuelva a intentar errores de límite de velocidad a mitad de la transmisión en el mismo turno en lugar de detener la respuesta.",
      "Recuperar ejecuciones aprobadas del plan después de una interrupción del sidecar.",
      "Evite que los avisos de accidentes con sidecar rompan una ventana que ya desapareció."
    ]
  },
  {
    "version": "0.7.0",
    "date": "2026-08-15",
    "highlights": [
      "Restrinja el acceso a los archivos de complementos al alcance del archivo declarado de cada complemento y envíe los archivos eliminados a la papelera para una fácil recuperación.",
      "Muestra el alcance del archivo declarado de cada complemento junto a sus permisos.",
      "Limite las solicitudes de red de complementos a la lista de dominios permitidos declarados de cada complemento.",
      "Reenviar canales desconocidos del panel de complementos al complemento para que las integraciones más profundas sigan funcionando.",
      "Evita que el colapso de la barra lateral parpadee cuando se activa.",
      "Haga que las ediciones del agente estén ancladas en la línea para que una edición interrumpida se recupere correctamente en lugar de finalizar el turno en silencio.",
      "Armoniza la jerarquía tipográfica de tarjetas para una interfaz más consistente.",
      "Actualice el shell del escritorio y el tiempo de ejecución del agente a las últimas versiones de Electron y pi."
    ]
  },
  {
    "version": "0.6.0",
    "date": "2026-08-14",
    "highlights": [
      "Abra el inspector de uso de contexto al hacer clic para ver las estadísticas de token y caché.",
      "Alternar la visibilidad del panel de trabajo con un nuevo método abreviado de teclado.",
      "Mantenga los borradores de nuevas tareas fuera del historial hasta que se envíe el primer mensaje.",
      "Agregue un selector de fuentes global personalizado con fuentes OFL incluidas para una tipografía personalizada.",
      "Recuerde los complementos utilizados recientemente en el iniciador para un acceso más rápido.",
      "Agregue la ruta de la sesión de copia al menú contextual para el modo desarrollador.",
      "Solucionar problemas de recorte del selector de fuentes y restablecimiento predeterminado del sistema.",
      "Mantenga macOS PI-Desktop en el Dock y presione Cmd+Tab después de cerrar la ventana.",
      "Mantener fijada la transcripción del chat cuando el compositor colapsa después del envío.",
      "Dale al panel de trabajo un estado vacío real con una guía más clara."
    ]
  },
  {
    "version": "0.5.11",
    "date": "2026-08-13",
    "highlights": [
      "Agregue disponibilidad sin conexión y actualización de metadatos para el mercado de complementos.",
      "Almacenar en caché los borradores del compositor por conversación para una recuperación más rápida de la sesión.",
      "Localice los títulos del panel de complementos y adapte el cromo de la ventana del panel.",
      "Se corrigió el color clave de la mascota en superficies oscuras.",
      "Reduzca la latencia de los accesos directos del iniciador de macOS para lograr interacciones más ágiles."
    ]
  },
  {
    "version": "0.5.10",
    "date": "2026-08-13",
    "highlights": [
      "Refine el cromo de la ventana del panel de complementos y las áreas seguras para que el contenido del complemento se mantenga alejado de los controles nativos.",
      "Pula la jerarquía de páginas de complementos y reduzca la copia general para un flujo de trabajo de extensión más claro.",
      "Utilice el icono de plantilla de bandeja de macOS correcto para obtener una apariencia más nítida de la barra de menú."
    ]
  },
  {
    "version": "0.5.9",
    "date": "2026-08-13",
    "highlights": [
      "Haga que el modo Objetivo utilice el manejo automático de permisos para un flujo de trabajo más consistente.",
      "Precaliente el iniciador de complementos global para que se abra más rápido, incluso mientras otra aplicación está enfocada.",
      "Proporcione a los paneles de complementos ventanas cromadas nativas con controles confiables de minimizar, maximizar y cerrar.",
      "Actualice el sitio de documentación bilingüe con guías y especificaciones completas en inglés y chino simplificado."
    ]
  },
  {
    "version": "0.5.8",
    "date": "2026-08-12",
    "highlights": [
      "Restaura el iniciador global de complementos Alt+Espacio de Windows, incluso cuando otra aplicación está enfocada.",
      "Mantenga PI-Desktop disponible en la bandeja del sistema cuando esté minimizado en macOS, Windows y Linux.",
      "Mejore la legibilidad del menú de selección nativo en temas claros y oscuros."
    ]
  },
  {
    "version": "0.5.7",
    "date": "2026-08-12",
    "highlights": [
      "Agregue preguntas de Asktool con selección única, selección múltiple, respuestas personalizadas, flujos de omisión y rechazo.",
      "Mantenga visible el progreso de varias preguntas con indicadores respondidos, no respondidos y omitidos.",
      "Coloque preguntas interactivas en la misma superficie de aprobación del compositor que las aprobaciones de planes y objetivos.",
      "Simplifique las tarjetas de aprobación y recuerde el modo de aprobación seleccionado para la siguiente solicitud."
    ]
  },
  {
    "version": "0.5.6",
    "date": "2026-08-11",
    "highlights": [
      "Abra los complementos instalados desde un iniciador de teclado global sin salir del espacio de trabajo actual.",
      "Contraiga los detalles ampliados del pensamiento, las herramientas y los subagentes para mantener legibles las conversaciones largas.",
      "Mantenga la configuración de tareas disponible durante los turnos activos y muestre estadísticas de rendimiento después de detenerse.",
      "Refine la jerarquía de las esquinas en toda la interfaz para una agrupación visual más clara."
    ]
  },
  {
    "version": "0.5.5",
    "date": "2026-08-11",
    "highlights": [
      "Visualice subagentes paralelos y sus relaciones de tareas directamente en la conversación.",
      "Mantenga compactas las referencias de archivos pegados y restaure sus chips después de detener un turno.",
      "Mantenga los controles de modo disponibles durante la creación de la sesión y la transcripción fijada después del envío.",
      "Recuperación más elegante cuando las herramientas nativas reciben una ruta de archivo incorrecta.",
      "Acciones polacas en el pie de página de la barra lateral y enlaces incluidos en los mensajes de los usuarios."
    ]
  },
  {
    "version": "0.5.4",
    "date": "2026-08-08",
    "highlights": [
      "Refina la mascota de la casa vacía con cambios de pose inactivos más lentos y reproducción continua al pasar el mouse."
    ]
  },
  {
    "version": "0.5.0",
    "date": "2026-08-07",
    "highlights": [
      "Ejecute subagentes delimitados detrás de una herramienta de tareas, con agentes definidos por el usuario, modelos fijados, atribución y persistencia de sesión.",
      "Administre subagentes desde Extensiones con recargas de registro y un estado de solo lectura más claro.",
      "Prepare e instale puntos de control de contexto durante el tiempo de inactividad mientras conserva el historial de transcripciones y muestra filas de compactación y advertencias.",
      "Agregue el modo Objetivo como segundo modo de contrato y conserve las referencias de archivos pegados mediante comandos de modo.",
      "Restaure los paneles respaldados por el host y el subagente cuando el host se vuelva a conectar, con diagnósticos de desmontaje de rutina más silenciosos.",
      "Pula el panel de trabajo y las superficies de extensión con metadatos, controles y contraste de tema oscuro más claros."
    ]
  },
  {
    "version": "0.4.3",
    "date": "2026-08-05",
    "highlights": [
      "Complete el flujo de trabajo del plan solo para agentes con puntos de control de Markdown duraderos, aprobación y ejecución en cola.",
      "Agregue servidores MCP con alcance de proyecto y habilidades con un control de alcance de Extensiones.",
      "Reforzar los permisos de rutas externas y el alcance de la búsqueda nativa en todos los espacios de trabajo.",
      "Hacer que las superficies de aprobación del plan se cierren después de que los comandos de resolución y modo cambien la sesión activa.",
      "Las conversaciones largas se compactan automáticamente: la transcripción guarda cada mensaje, marca dónde ocurrió cada compactación y le advierte para que pueda decidir si desea iniciar una nueva sesión."
    ]
  },
  {
    "version": "0.4.2",
    "date": "2026-08-03",
    "highlights": [
      "Muestra la tasa de aciertos de la caché de contexto en el encabezado de la transcripción del chat para una mejor transparencia."
    ]
  },
  {
    "version": "0.4.1",
    "date": "2026-08-02",
    "highlights": [
      "Actualice las versiones de GitHub y actualice automáticamente los enlaces al repositorio canónico de PI-Desktop.",
      "Actualice la documentación del proyecto, el complemento y la versión para usar el nombre del repositorio de PI-Desktop."
    ]
  },
  {
    "version": "0.4.0",
    "date": "2026-08-01",
    "highlights": [
      "Los complementos ahora pueden contribuir con habilidades, temas, servidores MCP, servicios residentes y un bus de mensajes entre complementos.",
      "El SDK del complemento declara todos los tipos de capacidades nuevas para que los autores puedan activarlas desde el manifiesto.",
      "El núcleo del host valida las contribuciones de capacidad y obtiene permisos por complemento automáticamente.",
      "El mensaje del sistema del agente ahora incluye habilidades declaradas por complemento para conversaciones con reconocimiento de herramientas.",
      "Página de complementos rediseñada con un selector de plantillas, recarga en caliente al guardar y herramientas de creación.",
      "Al crear un complemento a partir de una plantilla ahora se abre la carpeta con scaffolding como proyecto.",
      "Menú de encabezado del panel de trabajo unificado con controles más limpios y acciones contextuales.",
      "Estilos divididos en parciales por superficie; CSS duplicado y muerto eliminado."
    ]
  },
  {
    "version": "0.3.0",
    "date": "2026-07-31",
    "highlights": [
      "El archivo del proyecto de configuración ahora muestra secciones agrupadas (fijadas/todas/archivadas) con recuentos por sección, búsqueda en vivo y controles de clasificación.",
      "El ancho del muelle del panel de trabajo es más estrecho para mejores proporciones de diseño.",
      "Se corrigió el estilo del interruptor en la pista en el tema claro."
    ]
  },
  {
    "version": "0.2.11",
    "date": "2026-07-31",
    "highlights": [
      "La búsqueda global ahora encuentra chats, páginas, configuraciones y comandos integrados o complementarios en un solo lugar.",
      "Los controles de apariencia ahora usan tarjetas de vista previa de tema e idioma, y ​​el idioma automático sigue correctamente la configuración regional del sistema operativo.",
      "La configuración ahora tiene secciones dedicadas de IA y accesos directos para una navegación más clara.",
      "El agente ahora carga instrucciones de proyecto AGENTS.md/CLAUDE.md en capas, con editores para AGENTS.md global y de proyecto.",
      "El archivo del proyecto ahora busca títulos de sesiones y muestra la actividad más reciente, el recuento de sesiones, las marcas de tiempo y el historial ampliable.",
      "Se corrigió una falla de inicio del escritorio causada por la regresión de precarga en el espacio aislado.",
      "Reduzca el espacio auditado de las aplicaciones desempaquetadas de macOS en aproximadamente un 55 % y al mismo tiempo mantenga el resaltado de sintaxis fuera de línea y la compatibilidad con terminales nativos."
    ]
  },
  {
    "version": "0.2.10",
    "date": "2026-07-30",
    "highlights": [
      "Agregue una barra superior de conversación estilo Codex/WorkBuddy con controles mejorados.",
      "Actualice la transcripción del chat y reduzca el estilo de la prosa para mejorar la legibilidad.",
      "Unifique el encabezado del panel de trabajo con el menú contextual y anime el colapso de la barra lateral.",
      "Combine lanzadores de herramientas en un menú desplegable de creación para una interfaz más limpia.",
      "Acoplar el panel de trabajo dentro de la ventana fija en lugar de expandirlo.",
      "Controles polacos de la barra superior: alternancia de eliminación de duplicados, protección de controles, alineación de macOS."
    ]
  },
  {
    "version": "0.2.8",
    "date": "2026-07-29",
    "highlights": [
      "Las indicaciones de actualización y la configuración ahora abren notas de la versión traducidas completas.",
      "Las animaciones de expansión y contracción del panel de trabajo se sienten más fluidas.",
      "Las conversaciones largas compactan lotes de resultados de herramientas de gran tamaño de manera más confiable."
    ]
  },
  {
    "version": "0.2.7",
    "date": "2026-07-28",
    "highlights": [
      "Las respuestas de Markdown pueden representar imágenes, audio y videos en línea.",
      "Las imágenes remotas se muestran con la política de seguridad de contenido actualizada.",
      "El marcado de medios se desinfecta, por lo que solo se permiten etiquetas seguras."
    ]
  },
  {
    "version": "0.2.6",
    "date": "2026-07-28",
    "highlights": [
      "Los puntos de control de contexto de límite de turno compactan los chats largos sin ocultar el historial.",
      "Cambio de conversación más fluido con transcripciones almacenadas en caché y un marco estable.",
      "Las herramientas acopladas mantienen un ancho fijo para que el chat permanezca legible al lado del panel de trabajo.",
      "El menú Proyecto puede abrir la carpeta en el administrador de archivos de su sistema.",
      "Las filas de mensajes del compositor ya no muestran un ícono de marca principal."
    ]
  },
  {
    "version": "0.2.5",
    "date": "2026-07-28",
    "highlights": [
      "Navegación del panel de trabajo rediseñada con un carril de herramientas más claro.",
      "El cambio de tamaño de la ventana tiene en cuenta el panel, por lo que el diseño sigue siendo predecible.",
      "Los renderizados en streaming están aislados para una interacción más ágil.",
      "Las nuevas sesiones de razonamiento utilizan de forma predeterminada el pensamiento máximo cuando están disponibles.",
      "La transcripción permanece fijada en el último mensaje después de enviarlo."
    ]
  },
  {
    "version": "0.2.4",
    "date": "2026-07-28",
    "highlights": [
      "Los chips Composer mantienen los descendentes completamente visibles.",
      "Pi-ai actualizado para los modelos Claude más nuevos, incluida la compatibilidad con Opus 5."
    ]
  },
  {
    "version": "0.2.3",
    "date": "2026-07-28",
    "highlights": [
      "Copia del Shell reescrita en lenguaje de usuario sencillo en todas las configuraciones regionales.",
      "Selección, etiquetas CJK y pulido de movimiento de desplazamiento.",
      "Panel de trabajo y superficies claras de Configuración refinadas.",
      "Las instalaciones preliminares ahora descubren versiones estables más nuevas de GitHub."
    ]
  },
  {
    "version": "0.2.2",
    "date": "2026-07-27",
    "highlights": [
      "Mercado de complementos con catálogo remoto oficial y paneles de detalles.",
      "Paneles de complementos aislados y API cerradas de alto riesgo.",
      "Haga clic derecho en las barras de herramientas de la sección para crear proyectos o sesiones.",
      "Salpicadura de inicio, movimiento más suave y pulido i18n.",
      "La navegación superior del panel de trabajo admite el clic derecho para abrir herramientas."
    ]
  },
  {
    "version": "0.2.1",
    "date": "2026-07-27",
    "highlights": [
      "Las herramientas del panel de trabajo se conservan por conversación.",
      "La entrada de revisión tiene como ámbito la sesión que realizó las ediciones."
    ]
  },
  {
    "version": "0.2.0",
    "date": "2026-07-27",
    "highlights": [
      "La barra lateral separa proyectos y sesiones con un estado de tarea más claro.",
      "Respuestas del asistente de edición o bifurcación; barras de herramientas de mensajes con solo íconos.",
      "Entrada de revisión del espacio de trabajo después de ediciones exitosas del archivo.",
      "Asignaciones de atajos de teclado y modo de desarrollador para DevTools.",
      "catálogo de modelos pi es la autoridad para los modelos de proveedores.",
      "El control del pensamiento se encuentra al lado del modo en el compositor."
    ]
  },
  {
    "version": "0.1.1",
    "date": "2026-07-26",
    "highlights": [
      "Primer lanzamiento público: primer cliente de escritorio del agente de codificación de IA local.",
      "Modos de chat y agente con transmisión, niveles de pensamiento y gestión de modelos.",
      "Herramientas de espacio de trabajo con control de permisos, terminal, navegador y revisión de git.",
      "Núcleo de host de Rust para almacenamiento, secretos, sesiones y notificaciones.",
      "Base del complemento más interfaz de usuario dual en inglés/简体中文.",
      "Verificaciones de actualizaciones con respecto a las versiones de GitHub (en la aplicación cuando sea compatible)."
    ]
  }
];
