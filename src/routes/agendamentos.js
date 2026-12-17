const express = require('express')
const router = express.Router()
const { supabaseAdmin } = require('../config/supabase')
const { autenticar, exigirPerfil } = require('../middleware/auth')
const { enviarPushParaColaborador } = require('./push-pro')
const { horarioDoDia } = require('./horario-funcionamento')
const { precoServicoCliente } = require('./convenio')

// ============================================================
// Status que OCUPAM o horário de um barbeiro.
//
// 'concluido' PRECISA estar aqui. Sem ele, um cliente atendido mais cedo
// LIBERAVA o próprio horário: às 16h o barbeiro finalizava o atendimento
// das 17h, e as 17h voltavam a ser oferecidas — outro cliente marcava em
// cima. (Bug real, 13/07/2026.)
// 'bloqueado' idem: folga/bloqueio na agenda também ocupa.
// ============================================================
const STATUS_OCUPA_HORARIO = ['agendado', 'confirmado', 'andamento', 'concluido', 'bloqueado']

// ---- Realtime: avisa "agenda mudou" (broadcast, SEM dados de cliente) ----
async function pingAgenda(unidade_id) {
  try {
    const url = process.env.SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY
    if (!url || !key) return
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': key, 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({ messages: [{ topic: 'agenda', event: 'mudou', payload: { unidade_id: unidade_id || null, at: Date.now() } }] }),
    })
  } catch (e) { console.error('[ping agenda]', e.message) }
}
// GET /agendamentos/hoje?unidade_id=xxx
// Retorna agenda do dia — todos os perfis (filtrado por permissão)
router.get('/hoje', autenticar, async (req, res) => {
  try {
    const { unidade_id } = req.query
    const u = req.usuario
    const hoje = new Date()
    const ini = new Date(hoje.setHours(0,0,0,0)).toISOString()
    const fim = new Date(hoje.setHours(23,59,59,999)).toISOString()
    let query = supabaseAdmin
      .from('vw_agenda_dia')
      .select('*')
      .gte('data_hora_ini', ini)
      .lte('data_hora_ini', fim)
      .order('data_hora_ini')
    // Barbeiro colaborador só vê a própria agenda + colegas da unidade
    if (u.perfil === 'colaborador') {
      query = query.eq('unidade_id', u.unidade_id)
    } else if (u.perfil === 'gerente') {
      query = query.eq('unidade_id', u.unidade_id)
    } else if (['proprietario', 'caixa'].includes(u.perfil) && unidade_id) {
      query = query.eq('unidade_id', unidade_id)
    }
    const { data, error } = await query
    if (error) throw error
    return res.json(data)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ erro: 'Erro ao buscar agenda' })
  }
})
// GET /agendamentos?data=2025-05-15&colaborador_id=xxx
router.get('/', autenticar, async (req, res) => {
  try {
    const { data, colaborador_id, unidade_id, status } = req.query
    const u = req.usuario
    let query = supabaseAdmin
      .from('vw_agenda_dia')
      .select('*')
      .order('data_hora_ini')
    if (data) {
      const ini = new Date(data + 'T00:00:00').toISOString()
      const fim = new Date(data + 'T23:59:59').toISOString()
      query = query.gte('data_hora_ini', ini).lte('data_hora_ini', fim)
    }
    if (colaborador_id) query = query.eq('colaborador_id', colaborador_id)
    if (unidade_id)     query = query.eq('unidade_id', unidade_id)
    if (status)         query = query.eq('status', status)
    // Restrição por perfil
    if (u.perfil === 'colaborador') query = query.eq('unidade_id', u.unidade_id)
    if (u.perfil === 'gerente')     query = query.eq('unidade_id', u.unidade_id)
    if (u.perfil === 'cliente') {
      const { data: cli } = await supabaseAdmin.from('clientes').select('id').eq('user_id', u.user_id).single()
      if (cli) query = query.eq('cliente_id', cli.id)
    }
    const { data: rows, error } = await query
    if (error) throw error
    return res.json(rows)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ erro: 'Erro ao buscar agendamentos' })
  }
})
// GET /agendamentos/horarios-disponiveis?colaborador_id=xxx&data=2025-05-15&duracao=30
router.get('/horarios-disponiveis', autenticar, async (req, res) => {
  try {
    const { colaborador_id, data, duracao = 30 } = req.query
    if (!colaborador_id || !data) {
      return res.status(400).json({ erro: 'colaborador_id e data são obrigatórios' })
    }
    // Busca agendamentos e bloqueios do dia para o colaborador
    const ini = new Date(data + 'T00:00:00').toISOString()
    const fim = new Date(data + 'T23:59:59').toISOString()
    const [{ data: ocupados }, { data: bloqueios }] = await Promise.all([
      supabaseAdmin.from('agendamentos')
        .select('data_hora_ini, data_hora_fim')
        .eq('colaborador_id', colaborador_id)
        // inclui 'concluido': atendimento finalizado NÃO libera o horário dele
        .in('status', STATUS_OCUPA_HORARIO)
        .gte('data_hora_ini', ini).lte('data_hora_ini', fim),
      supabaseAdmin.from('bloqueios')
        .select('data_ini, data_fim')
        .eq('colaborador_id', colaborador_id)
        .gte('data_ini', ini).lte('data_ini', fim)
    ])
    // Horário de funcionamento do dia (feriado > período especial > padrão), configurável no PRO
    let unidadeCol = null
    try {
      const { data: c } = await supabaseAdmin.from('colaboradores').select('unidade_id').eq('id', colaborador_id).maybeSingle()
      unidadeCol = c && c.unidade_id
    } catch (_) {}
    const hf = await horarioDoDia(data, unidadeCol)
    if (!hf) return res.json([])   // fechado
    const inicio = hf.abre, fimDia = hf.fecha
    const slots = []
    const passo = 30
    for (let min = inicio; min + parseInt(duracao) <= fimDia; min += passo) {
      const slotIni = new Date(data + 'T00:00:00')
      slotIni.setMinutes(slotIni.getMinutes() + min)
      const slotFim = new Date(slotIni)
      slotFim.setMinutes(slotFim.getMinutes() + parseInt(duracao))
      // Verifica conflito com agendamentos
      const ocupado = (ocupados || []).some(ag => {
        const agIni = new Date(ag.data_hora_ini)
        const agFim = new Date(ag.data_hora_fim)
        return slotIni < agFim && slotFim > agIni
      })
      // Verifica conflito com bloqueios
      const bloqueado = (bloqueios || []).some(bl => {
        const blIni = new Date(bl.data_ini)
        const blFim = new Date(bl.data_fim)
        return slotIni < blFim && slotFim > blIni
      })
      const hora = `${String(Math.floor(min/60)).padStart(2,'0')}:${String(min%60).padStart(2,'0')}`
      slots.push({ hora, disponivel: !ocupado && !bloqueado, data_hora: slotIni.toISOString() })
    }
    return res.json(slots)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ erro: 'Erro ao buscar horários' })
  }
})
// POST /agendamentos
router.post('/', autenticar, async (req, res) => {
  try {
    const { colaborador_id, cliente_id, cliente_nome, servico_id, unidade_id, data_hora_ini, observacao } = req.body
    if (!colaborador_id || !servico_id || !unidade_id || !data_hora_ini) {
      return res.status(400).json({ erro: 'Campos obrigatórios: colaborador_id, servico_id, unidade_id, data_hora_ini' })
    }
    // Busca duração do serviço
    const { data: servico } = await supabaseAdmin
      .from('servicos').select('*').eq('id', servico_id).single()
    if (!servico) return res.status(404).json({ erro: 'Serviço não encontrado' })
    // TEMPO DE ATENDIMENTO: quem está agendando (caixa, gerente ou barbeiro) pode
    // definir a duração — o mesmo "cabelo e barba" leva 15 ou 45 min dependendo do
    // cliente, e quem está na barbearia sabe melhor que o cadastro.
    // Se não vier nada no body, usa a duração padrão do serviço.
    // ⚠️ IMPORTANTE: a duração escolhida entra AQUI, antes da checagem de conflito.
    // Antes o `fim` era sempre calculado com a duração do CADASTRO: quem agendasse
    // 60 min num serviço de 30 tinha o conflito checado só nos primeiros 30 min e
    // podia sobrepor o cliente seguinte sem aviso.
    let dur = parseInt(req.body.duracao || req.body.duracao_min, 10)
    if (!dur || isNaN(dur) || dur < 5 || dur > 480) {
      // Sem duração explícita: usa o TEMPO INDIVIDUAL do barbeiro para este serviço
      // (ex.: iniciante 30 no que é 15); se não tiver, cai na duração padrão do serviço.
      let durPadrao = servico.duracao_min || 30
      try {
        const { data: tb } = await supabaseAdmin.from('colaborador_servico_tempo')
          .select('duracao_min').eq('colaborador_id', colaborador_id).eq('servico_id', servico_id).maybeSingle()
        if (tb && parseInt(tb.duracao_min, 10) > 0) durPadrao = parseInt(tb.duracao_min, 10)
      } catch (_) {}
      dur = durPadrao
    }
    const ini = new Date(data_hora_ini)
    const fim = new Date(ini.getTime() + dur * 60000)
    // ENCAIXE é a exceção: sobrepõe qualquer horário (agendamento existente,
    // antes de abrir, depois de fechar). Só valida conflito quando NÃO é encaixe.
    const ehEncaixe = !!(req.body.encaixe)
    if (!ehEncaixe) {
      const { data: conflito } = await supabaseAdmin
        .from('agendamentos')
        .select('id')
        .eq('colaborador_id', colaborador_id)
        // inclui 'concluido': horário já atendido continua ocupado
        .in('status', STATUS_OCUPA_HORARIO)
        .lt('data_hora_ini', fim.toISOString())
        .gt('data_hora_fim', ini.toISOString())
      if (conflito && conflito.length > 0) {
        return res.status(409).json({ erro: 'Horário já ocupado para este profissional' })
      }
    }
    const { data: novo, error } = await supabaseAdmin
      .from('agendamentos')
      .insert({
        colaborador_id,
        cliente_id:    cliente_id || null,
        cliente_nome:  cliente_nome || null,
        servico_id,
        unidade_id,
        data_hora_ini: ini.toISOString(),
        data_hora_fim: fim.toISOString(),
        valor:         await precoServicoCliente(servico, cliente_id),
        observacao:    observacao || null,
        encaixe:       ehEncaixe,
        status:        'agendado',
        canal_origem:  req.usuario.perfil === 'cliente' ? 'pwa' : 'sistema',
        criado_por:    req.usuario.perfil !== 'cliente' ? req.usuario.id : null
      })
      .select()
      .single()
    if (error) throw error
    pingAgenda(unidade_id)
    // Push pro barbeiro: só se o agendamento é pra HOJE (fuso SP) e quem criou
    // NÃO é o próprio barbeiro (ele já sabe).
    try {
      const ymdSP = (d) => new Date(new Date(d).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10)
      const ehHoje = ymdSP(ini) === ymdSP(Date.now())
      const criadoPeloProprio = (req.usuario.perfil === 'colaborador' && req.usuario.id === colaborador_id)
      if (ehHoje && !criadoPeloProprio) {
        const hora = new Date(ini.getTime() - 3 * 3600 * 1000).toISOString().slice(11, 16)
        const quem = cliente_nome || 'Cliente'
        enviarPushParaColaborador(colaborador_id, {
          titulo: '📅 Novo agendamento hoje',
          corpo:  hora + ' — ' + quem + (servico.nome ? ' · ' + servico.nome : ''),
          url:    '/app1989-dashboard',
          tag:    'ag-' + novo.id
        }).catch(() => {})
      }
    } catch (e) { console.error('[push agendamento]', e.message) }
    return res.status(201).json(novo)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ erro: 'Erro ao criar agendamento' })
  }
})
// ------------------------------------------------------------
// POST /agendamentos/recorrente — #3 AGENDAMENTO RECORRENTE
// Cliente que vem sempre no mesmo dia da semana (ex.: toda sexta 18h).
// Cria UM agendamento por data (cada um fica independente na agenda: dá pra
// mover/cancelar/finalizar um sem mexer nos outros).
// Quem pode: caixa, barbeiro, gerente (e proprietário). Cliente não.
// body: { cliente_id?, cliente_nome, servico_id, colaborador_id, unidade_id,
//         hora:'HH:MM', duracao?, dias_semana:[0..6] (0=domingo),
//         data_ini:'YYYY-MM-DD', data_fim?:'YYYY-MM-DD', ocorrencias?:N, observacao? }
// Termina em data_fim OU após N ocorrências (o que vier primeiro). Teto: 60 datas / 1 ano.
// Horário já ocupado naquela data é PULADO (não sobrepõe) e volta na lista "pulados".
// ------------------------------------------------------------
router.post('/recorrente', autenticar, exigirPerfil('proprietario', 'gerente', 'caixa', 'colaborador'), async (req, res) => {
  try {
    const { cliente_id, cliente_nome, servico_id, colaborador_id, unidade_id, hora, data_ini, data_fim, observacao } = req.body || {}
    const dias = (Array.isArray(req.body.dias_semana) ? req.body.dias_semana : []).map(Number).filter(d => d >= 0 && d <= 6)
    const maxOc = Math.min(parseInt(req.body.ocorrencias, 10) || 60, 60)
    if (!colaborador_id || !servico_id || !unidade_id) return res.status(400).json({ erro: 'Informe barbeiro, serviço e unidade.' })
    if (!cliente_id && !String(cliente_nome || '').trim()) return res.status(400).json({ erro: 'Informe o cliente.' })
    if (!/^\d{2}:\d{2}$/.test(String(hora || ''))) return res.status(400).json({ erro: 'Informe o horário.' })
    if (!dias.length) return res.status(400).json({ erro: 'Escolha ao menos um dia da semana.' })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data_ini || ''))) return res.status(400).json({ erro: 'Informe a data de início.' })
    if (!data_fim && !req.body.ocorrencias) return res.status(400).json({ erro: 'Informe até quando (data final ou nº de vezes).' })
    if (data_fim && data_fim < data_ini) return res.status(400).json({ erro: 'A data final deve ser depois da inicial.' })
    // barbeiro só marca recorrente na PRÓPRIA agenda
    if (req.usuario.perfil === 'colaborador' && String(req.usuario.id) !== String(colaborador_id)) {
      return res.status(403).json({ erro: 'Você só pode marcar recorrente na sua agenda.' })
    }

    const { data: servico } = await supabaseAdmin.from('servicos').select('*').eq('id', servico_id).single()
    if (!servico) return res.status(404).json({ erro: 'Serviço não encontrado' })
    const valorAg = await precoServicoCliente(servico, cliente_id)
    let dur = parseInt(req.body.duracao || req.body.duracao_min, 10)
    if (!dur || isNaN(dur) || dur < 5 || dur > 480) {
      let durPadrao = servico.duracao_min || 30
      try {
        const { data: tb } = await supabaseAdmin.from('colaborador_servico_tempo')
          .select('duracao_min').eq('colaborador_id', colaborador_id).eq('servico_id', servico_id).maybeSingle()
        if (tb && parseInt(tb.duracao_min, 10) > 0) durPadrao = parseInt(tb.duracao_min, 10)
      } catch (_) {}
      dur = durPadrao
    }

    // datas da série (fuso de Montenegro -03:00)
    const limiteAno = new Date(new Date(data_ini + 'T12:00:00-03:00').getTime() + 366 * 86400000)
    const fimSerie = data_fim ? new Date(data_fim + 'T12:00:00-03:00') : limiteAno
    const datas = []
    for (let d = new Date(data_ini + 'T12:00:00-03:00'); d <= fimSerie && d <= limiteAno && datas.length < maxOc; d = new Date(d.getTime() + 86400000)) {
      const ymd = new Date(d.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10)
      const dow = new Date(ymd + 'T12:00:00Z').getUTCDay()
      if (dias.indexOf(dow) !== -1) datas.push(ymd)
    }
    if (!datas.length) return res.status(400).json({ erro: 'Nenhuma data cai nesses dias da semana dentro do período.' })

    // agendamentos já existentes do barbeiro no período (para pular conflitos)
    const iniJan = new Date(datas[0] + 'T00:00:00-03:00')
    const fimJan = new Date(datas[datas.length - 1] + 'T23:59:59-03:00')
    const { data: existentes } = await supabaseAdmin.from('agendamentos')
      .select('data_hora_ini, data_hora_fim')
      .eq('colaborador_id', colaborador_id).in('status', STATUS_OCUPA_HORARIO)
      .lt('data_hora_ini', fimJan.toISOString()).gt('data_hora_fim', iniJan.toISOString())

    const agoraMs = Date.now()
    const grupo = 'REC-' + Date.now().toString(36)
    const linhas = [], pulados = []
    for (const ymd of datas) {
      const ini = new Date(ymd + 'T' + hora + ':00-03:00')
      const fim = new Date(ini.getTime() + dur * 60000)
      if (ini.getTime() < agoraMs) { pulados.push({ data: ymd, motivo: 'já passou' }); continue }
      const choca = (existentes || []).some(a => new Date(a.data_hora_ini) < fim && new Date(a.data_hora_fim) > ini)
      if (choca) { pulados.push({ data: ymd, motivo: 'horário ocupado' }); continue }
      linhas.push({
        colaborador_id, cliente_id: cliente_id || null, cliente_nome: cliente_nome || null,
        servico_id, unidade_id,
        data_hora_ini: ini.toISOString(), data_hora_fim: fim.toISOString(),
        valor: valorAg, encaixe: false, status: 'agendado',
        observacao: ((observacao ? String(observacao).trim() + ' · ' : '') + 'Recorrente ' + grupo).slice(0, 500),
        canal_origem: 'sistema', criado_por: req.usuario.id,
      })
    }
    let criados = []
    if (linhas.length) {
      const { data, error } = await supabaseAdmin.from('agendamentos').insert(linhas).select('id, data_hora_ini')
      if (error) throw error
      criados = data || []
    }
    pingAgenda(unidade_id)
    console.log(`[recorrente] ${req.usuario.nome} criou ${criados.length} (pulou ${pulados.length}) ${grupo}`)
    return res.status(201).json({ ok: true, grupo, criados: criados.length, datas_criadas: criados.map(c => c.data_hora_ini), pulados })
  } catch (err) {
    console.error('[agendamentos/recorrente]', err.message)
    return res.status(500).json({ erro: 'Erro ao criar agendamento recorrente' })
  }
})

// PUT /agendamentos/:id/status
// GET /agendamentos/transferidos-presos — agendamentos FUTUROS que ficaram numa unidade,
// mas cujo barbeiro HOJE está em outra (foi transferido). Detecção dinâmica; não resolvidos.
// Gerente/caixa veem só a própria unidade; proprietário pode passar ?unidade_id.
router.get('/transferidos-presos', autenticar, exigirPerfil('proprietario', 'gerente', 'caixa'), async (req, res) => {
  try {
    let unidadeAlvo = req.query.unidade_id
    if (req.usuario.perfil !== 'proprietario') unidadeAlvo = req.usuario.unidade_id
    if (!unidadeAlvo) return res.json([])
    const agora = new Date().toISOString()
    const { data: ags, error } = await supabaseAdmin.from('agendamentos')
      .select('id, data_hora_ini, cliente_nome, status, unidade_id, servicos(nome), colaboradores!colaborador_id(nome, unidade_id)')
      .eq('unidade_id', unidadeAlvo)
      .in('status', ['agendado', 'confirmado', 'andamento'])
      .gte('data_hora_ini', agora)
      .eq('transferencia_resolvida', false)
      .order('data_hora_ini', { ascending: true })
    if (error) throw error
    const presos = (ags || [])
      .filter(a => a.colaboradores && a.colaboradores.unidade_id && String(a.colaboradores.unidade_id) !== String(a.unidade_id))
      .map(a => ({
        id: a.id,
        data_hora: a.data_hora_ini,
        cliente:  a.cliente_nome,
        servico:  a.servicos ? a.servicos.nome : null,
        barbeiro: a.colaboradores ? a.colaboradores.nome : null
      }))
    return res.json(presos)
  } catch (e) {
    console.error('[transferidos-presos]', e.message)
    return res.status(500).json({ erro: 'Erro ao buscar agendamentos presos' })
  }
})

// POST /agendamentos/:id/transferencia-resolvida — tira o agendamento da lista de pendências
// (só marca o alerta como resolvido; NÃO move nem cancela o agendamento).
router.post('/:id/transferencia-resolvida', autenticar, exigirPerfil('proprietario', 'gerente', 'caixa'), async (req, res) => {
  try {
    const { error } = await supabaseAdmin.from('agendamentos')
      .update({ transferencia_resolvida: true }).eq('id', req.params.id)
    if (error) throw error
    return res.json({ ok: true })
  } catch (e) {
    console.error('[transferencia-resolvida]', e.message)
    return res.status(500).json({ erro: 'Erro ao marcar como resolvido' })
  }
})

router.put('/:id/status', autenticar, async (req, res) => {
  try {
    const { id } = req.params
    const { status } = req.body
    const u = req.usuario
    const statusValidos = ['agendado','confirmado','andamento','concluido','cancelado','nao_compareceu']
    if (!statusValidos.includes(status)) {
      return res.status(400).json({ erro: 'Status inválido' })
    }
    // Colaborador só pode alterar status dos próprios agendamentos
    const { data: ag } = await supabaseAdmin.from('agendamentos').select('colaborador_id').eq('id', id).single()
    if (!ag) return res.status(404).json({ erro: 'Agendamento não encontrado' })
    if (u.perfil === 'colaborador' && ag.colaborador_id !== u.id) {
      return res.status(403).json({ erro: 'Sem permissão para alterar este agendamento' })
    }
    const { data, error } = await supabaseAdmin
      .from('agendamentos').update({ status }).eq('id', id).select().single()
    if (error) throw error
    pingAgenda(data && data.unidade_id)
    return res.json(data)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ erro: 'Erro ao atualizar agendamento' })
  }
})
// ITEM 3 — alterar a duração (tempo de atendimento) de um agendamento.
// body: { duracao } em minutos. Recalcula data_hora_fim a partir do início.
router.put('/:id/duracao', autenticar, async (req, res) => {
  try {
    const { id } = req.params
    const dur = parseInt(req.body && req.body.duracao)
    const u = req.usuario
    if (!dur || dur < 5 || dur > 480) {
      return res.status(400).json({ erro: 'Informe uma duração entre 5 e 480 minutos.' })
    }
    const { data: ag } = await supabaseAdmin.from('agendamentos')
      .select('colaborador_id, data_hora_ini, unidade_id').eq('id', id).single()
    if (!ag) return res.status(404).json({ erro: 'Agendamento não encontrado' })
    // Colaborador só altera os próprios; gerente/caixa/proprietário podem todos.
    if (u.perfil === 'colaborador' && ag.colaborador_id !== u.id) {
      return res.status(403).json({ erro: 'Sem permissão para alterar este agendamento' })
    }
    const ini = new Date(ag.data_hora_ini)
    const fim = new Date(ini.getTime() + dur * 60000)
    const { data, error } = await supabaseAdmin
      .from('agendamentos').update({ data_hora_fim: fim.toISOString() }).eq('id', id).select().single()
    if (error) throw error
    pingAgenda(data && data.unidade_id)
    return res.json({ ok: true, duracao: dur, data_hora_fim: fim.toISOString() })
  } catch (err) {
    console.error('[agendamentos/duracao]', err.message)
    return res.status(500).json({ erro: 'Erro ao alterar tempo de atendimento' })
  }
})
module.exports = router
