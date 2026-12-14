// ============================================================
// HORÁRIO DE FUNCIONAMENTO — fonte ÚNICA para agenda, app do cliente e bot.
// Ordem de prioridade para um dia:
//   1) Feriado cadastrado naquele dia (fechado / horário próprio / padrão 09h–18h)
//   2) Período ESPECIAL que cobre a data (ex.: dezembro) — da unidade ou de todas
//   3) Horário PADRÃO do dia da semana — da unidade ou de todas
//   4) Se a tabela não existir/estiver vazia: o horário antigo fixo
// Config fica em cache por 60 s (não consulta o banco a cada horário).
// ============================================================
const { supabaseAdmin } = require('../config/supabase')

let _cache = null, _cacheEm = 0
const TTL = 60 * 1000

function hmToMin(hm) {
  const p = String(hm || '').split(':'); return (parseInt(p[0], 10) || 0) * 60 + (parseInt(p[1], 10) || 0)
}
function limparCacheHorario() { _cache = null; _cacheEm = 0 }

async function carregarConfig() {
  if (_cache && Date.now() - _cacheEm < TTL) return _cache
  const hoje = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10)
  let regras = [], feriados = []
  try {
    const r = await supabaseAdmin.from('horario_funcionamento').select('*')
    if (!r.error) regras = r.data || []
  } catch (_) {}
  try {
    const f = await supabaseAdmin.from('feriados').select('data, fechado, hora_abre, hora_fecha').gte('data', hoje.slice(0, 4) + '-01-01')
    if (!f.error) feriados = f.data || []
  } catch (_) {}
  const fer = {}
  feriados.forEach(x => { fer[String(x.data).slice(0, 10)] = x })
  _cache = { regras, fer }; _cacheEm = Date.now()
  return _cache
}

function fallbackAntigo(dow, ehFeriado) {
  if (dow === 0) return null
  if (ehFeriado || dow === 6) return { abre: 9 * 60, fecha: 18 * 60 }
  return { abre: 10 * 60, fecha: 20 * 60 }
}
function deRegra(r) { return r.fechado ? null : { abre: hmToMin(r.hora_abre), fecha: hmToMin(r.hora_fecha) } }

// dataStr 'YYYY-MM-DD' (dia em Brasília). Retorna { abre, fecha } em minutos, ou null se fechado.
async function horarioDoDia(dataStr, unidade_id) {
  const d = String(dataStr).slice(0, 10)
  const p = d.split('-').map(Number)
  const dow = new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()
  const { regras, fer } = await carregarConfig()
  // 1) feriado
  const f = fer[d]
  if (f) {
    if (f.fechado) return null
    if (f.hora_abre && f.hora_fecha) return { abre: hmToMin(f.hora_abre), fecha: hmToMin(f.hora_fecha) }
    return { abre: 9 * 60, fecha: 18 * 60 }
  }
  const doDia = regras.filter(r => Number(r.dia_semana) === dow)
  const daUnidade = r => unidade_id && r.unidade_id === unidade_id
  const todas = r => !r.unidade_id
  // 2) período especial que cobre a data
  const esp = doDia.filter(r => r.data_ini && r.data_fim && String(r.data_ini).slice(0, 10) <= d && String(r.data_fim).slice(0, 10) >= d)
  const e = esp.find(daUnidade) || esp.find(todas)
  if (e) return deRegra(e)
  // período especial existe para a data mas não para este dia da semana -> segue o padrão
  // 3) padrão
  const pad = doDia.filter(r => !r.data_ini)
  const pp = pad.find(daUnidade) || pad.find(todas)
  if (pp) return deRegra(pp)
  // 4) sem configuração
  return fallbackAntigo(dow, false)
}

module.exports = { horarioDoDia, carregarConfig, limparCacheHorario, hmToMin }
