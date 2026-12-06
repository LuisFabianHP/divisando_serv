---
applyTo: '**/*-pm-*'
---

# Scripts de Postman

Genera únicamente JavaScript destinado a la pestaña correspondiente de Postman. Adapta el script a la colección, carpeta o request disponible; no incluyas JSON completo ni explicaciones adicionales.

## Pre-request

Cuando el nombre del archivo contenga `-pre-`:

- Usa la API `pm` para variables, headers, body, parámetros y valores dinámicos.
- No accedas a `pm.response`: la respuesta todavía no existe.
- No escribas tests con `pm.test` o `pm.expect`.
- No expongas tokens, secretos ni credenciales reales; usa variables de entorno o colección.
- Usa nombres claros para variables y evita asumir scopes distintos del necesario.

## Post-response

Cuando el nombre del archivo contenga `-post-`:

- Usa `pm.test` con aserciones descriptivas.
- Usa `pm.expect` y `pm.response` para validar status, body, headers y tiempo de respuesta.
- Parsea `pm.response.json()` dentro del callback o contexto donde se necesita.
- No declares una variable global únicamente para conservar el body parseado.
- Valida contratos relevantes sin duplicar aserciones triviales.
- Si la respuesta puede no ser JSON, comprueba el tipo o contenido antes de parsearla.

Mantén los scripts pequeños, legibles y compatibles con el sandbox de Postman.
