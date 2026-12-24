# Despliegues

Panel para desplegar builds con aprobación. No contiene código de los proyectos.

- **Nuevo despliegue:** *Actions > deploy > Run workflow*. En *Use workflow from* abrir **Tags**, elegir el build (por ejemplo `api-v1.2.1`) y pulsar *Run workflow*.
- **Aprobar:** abrir la ejecución que espera, *Review deployments*, marcar **Aprobadores** y *Approve and deploy*. *Reject* la descarta.
- **Volver atrás:** un despliegue nuevo con un build anterior. La base no vuelve atrás.
- **Orden:** base, api, web, app.
- **¿Falta un build en la lista?** *Actions > lista de builds > Run workflow*. Sola se actualiza cada 10 minutos o algo más.
