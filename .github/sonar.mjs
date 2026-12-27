/**
 * Análisis de SonarQube dentro del propio build: levanta un servidor temporal, analiza,
 * publica el reporte al pie de la página del build y falla si queda un aviso sin resolver.
 * El código no sale de esta máquina. El archivo es el mismo en todos los repositorios.
 *
 *   node .github/sonar.mjs            levanta su propio SonarQube y lo apaga al terminar
 *
 * .github/sonar.json: { "nota": "...", "noAplica": [{ "regla", "archivo", "cantidad", "razon" }] }
 * Un aviso solo se acepta con su razón escrita. Si aparece uno más, o sobra una razón, el build falla.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const SERVER = 'sonarqube:community@sha256:823d10b1fb7b1524c9abd339f13caefbe52a5d1e26f5b3d436099b0aa7e941dc'
const SCANNER = 'sonarsource/sonar-scanner-cli@sha256:8bb84373f00346f9a579adb7ccb2999f8cd050ab7167fa9ae08a16069de03c84'
// Ruta completa: así nadie puede colar otro "docker" en el camino.
const DOCKER = process.env.DOCKER ?? '/usr/bin/docker'
const NAME = 'sonar-del-build'
const URL_BASE = 'http://127.0.0.1:9100'
const LANGUAGES = ['ts', 'js', 'css', 'web', 'docker', 'java', 'kotlin', 'xml', 'kubernetes']
const PROFILE = 'Sonar way comprehensive'
const MAX_DUPLICATION = 3

const properties = readFileSync('sonar-project.properties', 'utf8')
const property = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(properties)?.[1].trim()
const project = property('sonar.projectKey')
const config = existsSync('.github/sonar.json') ? JSON.parse(readFileSync('.github/sonar.json', 'utf8')) : {}
const accepted = config.noAplica ?? []

const docker = (args, stdio = 'inherit') => execFileSync(DOCKER, args, { stdio })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Usuario de fábrica de un servidor que nace y muere en este build y solo escucha aquí.
const headers = { authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}` }

async function api(path, params = {}, method = 'GET') {
  const res = await fetch(`${URL_BASE}/api/${path}?${new URLSearchParams(params)}`, { method, headers })
  const text = await res.text()
  if (!res.ok) throw new Error(`Sonar respondió ${res.status} en ${path}: ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : {}
}

async function until(what, seconds, check, end = Date.now() + seconds * 1000) {
  const result = await check().catch(() => null)
  if (result) return result
  if (Date.now() > end) throw new Error(`Sonar no terminó a tiempo: ${what}`)
  await sleep(2000)
  return until(what, seconds, check, end)
}

async function analyze() {
  docker(['network', 'create', NAME], 'ignore')
  docker(['run', '-d', '--name', NAME, '--network', NAME, '-p', '127.0.0.1:9100:9000', '-e', 'SONAR_ES_BOOTSTRAP_CHECKS_DISABLE=true', '-e', 'SONAR_TELEMETRY_ENABLE=false', SERVER], 'ignore')
  await until('arrancar', 240, async () => (await api('system/status')).status === 'UP')
  await Promise.all(LANGUAGES.map((language) => api('qualityprofiles/set_default', { language, qualityProfile: PROFILE }, 'POST')))
  const { token } = await api('user_tokens/generate', { name: 'build' }, 'POST')
  docker(['run', '--rm', '--network', NAME, '--user', 'root', '-v', `${process.cwd()}:/usr/src`, '-e', `SONAR_HOST_URL=http://${NAME}:9000`, '-e', `SONAR_TOKEN=${token}`, SCANNER, '-Dsonar.working.directory=/tmp/sonar', '-Dsonar.scm.disabled=true'])
  const status = await until('procesar el análisis', 180, async () => {
    const { queue, current } = await api('ce/component', { component: project })
    return queue.length === 0 && ['SUCCESS', 'FAILED', 'CANCELED'].includes(current?.status) ? current.status : null
  })
  if (status !== 'SUCCESS') throw new Error(`Sonar no pudo procesar el análisis: ${status}`)
}

async function all(path, key, params) {
  const page = (p) => api(path, { ...params, ps: 500, p })
  const first = await page(1)
  // Sonar entrega como mucho 10 000 avisos: 20 páginas de 500.
  const pages = Math.min(20, Math.ceil(first.paging.total / 500))
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => page(i + 2)))
  return [first, ...rest].flatMap((r) => r[key])
}

const file = (component) => component.slice(component.indexOf(':') + 1)
const cell = (text) => String(text).replaceAll('|', String.raw`\|`).replaceAll('<', '&lt;').replaceAll('\n', ' ')
const KIND = { BUG: 'Bug', VULNERABILITY: 'Vulnerabilidad', CODE_SMELL: 'Code smell' }
const LEVEL = { BLOCKER: 'Bloqueante', CRITICAL: 'Crítico', MAJOR: 'Mayor', MINOR: 'Menor', INFO: 'Información' }

function table(issues) {
  const rows = issues.slice(0, 200).map((i) => `| ${KIND[i.type]} | ${LEVEL[i.severity]} | \`${file(i.component)}:${i.line ?? 1}\` | ${cell(i.message)} | ${i.rule} |`)
  return ['| Tipo | Gravedad | Dónde | Qué dice | Regla |', '|---|---|---|---|---|', ...rows].join('\n')
}

async function report() {
  const issues = await all('issues/search', 'issues', { componentKeys: project, resolved: 'false' })
  const hotspots = await all('hotspots/search', 'hotspots', { project, status: 'TO_REVIEW' })
  const keys = ['ncloc', 'coverage', 'duplicated_lines_density', 'cognitive_complexity']
  const { component } = await api('measures/component', { component: project, metricKeys: keys.join(',') })
  const measure = Object.fromEntries(component.measures.map((m) => [m.metric, m.value]))

  const matches = (rule, issue) => issue.rule.endsWith(`:${rule.regla}`) && file(issue.component) === rule.archivo
  const open = issues.filter((i) => !accepted.some((a) => matches(a, i)))
  const problems = []
  for (const a of accepted) {
    const count = issues.filter((i) => matches(a, i)).length
    if (count !== a.cantidad) problems.push(`${a.regla} en ${a.archivo}: hay ${count} avisos y la razón escrita cubre ${a.cantidad}.`)
  }
  const duplication = Number(measure.duplicated_lines_density ?? 0)
  if (open.length) problems.push(`${open.length} avisos por corregir.`)
  if (hotspots.length) problems.push(`${hotspots.length} puntos de seguridad por revisar.`)
  if (duplication > MAX_DUPLICATION) problems.push(`Código repetido: ${duplication} % (máximo ${MAX_DUPLICATION} %).`)

  const coverage = measure.coverage && property('sonar.javascript.lcov.reportPaths') ? `${measure.coverage} %` : 'sin medir'
  const count = (type) => open.filter((i) => i.type === type).length
  const out = [
    `## Calidad del código: ${property('sonar.projectName')}`,
    problems.length ? '**NO PASA**' : '**PASA**: ningún aviso por corregir.',
    ...problems.map((p) => `- ${p}`),
    '',
    '| Bugs | Vulnerabilidades | Puntos de seguridad | Code smells | Repetido | Cobertura | Líneas |',
    '|---|---|---|---|---|---|---|',
    `| ${count('BUG')} | ${count('VULNERABILITY')} | ${hotspots.length} | ${count('CODE_SMELL')} | ${duplication} % | ${coverage} | ${measure.ncloc ?? 0} |`,
    '',
  ]
  if (open.length) out.push('### Por corregir', table(open), '')
  if (hotspots.length) out.push('### Puntos de seguridad', ...hotspots.map((h) => `- \`${file(h.component)}:${h.line ?? 1}\` ${cell(h.message)}`), '')
  if (accepted.length) {
    const reasons = accepted.map((a) => `| ${a.regla} | \`${a.archivo}\` | ${a.cantidad} | ${cell(a.razon)} |`)
    out.push('### Avisos que no aplican, y por qué', '| Regla | Dónde | Cantidad | Razón |', '|---|---|---|---|', ...reasons, '')
  }
  if (config.nota) out.push(`> ${config.nota}`, '')
  const text = out.join('\n')
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
  return problems.length === 0
}

try {
  await analyze()
  if (!(await report())) process.exitCode = 1
} finally {
  try {
    docker(['rm', '-f', '-v', NAME], 'ignore')
    docker(['network', 'rm', NAME], 'ignore')
  } catch {
    console.log('No se pudo apagar el Sonar temporal.')
  }
}
