const express = require('express')
const router  = express.Router()
const bcrypt  = require('bcryptjs')
const { supabaseAdmin } = require('../config/supabase')
const { autenticar, exigirPerfil } = require('../middleware/auth')
const { validarSenhaAutorizacao } = require('../middleware/autorizacao')
const { enviarPushParaColaborador } = require('./push-pro')
const { sincronizarBaixaComanda } = require('./estoque-sync')
const { creditarPontosComanda } = require('./pontos')

const ADMIN    = exigirPerfil('proprietario')
const ADM_GER  = exigirPerfil('proprietario','gerente')
const TODOS    = exigirPerfil('proprietario','gerente','colaborador','caixa')

// Normaliza a forma de pagamento para os valores que o banco aceita.
function normalizarForma(f) {
  const s = String(f || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (s.includes('din')) return 'dinheiro'
  if (s.includes('cred')) return 'credito'
  if (s.includes('deb')) return 'debito'
  if (s.includes('pix')) return 'pix'
  return 'dinheiro'
}

// ============================================================
// ESTORNO DA COMANDA LIGADA A UM AGENDAMENTO (itens 5 + 9)
// ------------------------------------------------------------
// Reaproveita a MESMA lógica do POST /comandas/:id/estornar:
//  - devolve os pontos resgatados (pontos_resgatados) à carteira do cliente
//  - apaga a(s) comanda(s) ligada(s) ao agendamento (sai do faturamento)
// É best-effort: se algo falhar aqui, o cancelamento/exclusão do agendamento
// segue mesmo assim (não trava a ação principal do caixa).
// Chamado quando um agendamento é APAGADO (DELETE) ou CANCELADO (PATCH status=cancelado).
async function estornarComandasDoAgendamento(agendamentoId) {
  if (!agendamentoId) return { estornadas: 0, pontos_devolvidos: 0 }
  let estornadas = 0
  let pontosDevolvidos = 0
  try {
    // Todas as comandas ligadas a este agendamento (aberta, finalizada, etc).
    const { data: comandas } = await supabaseAdmin
      .from('comandas')
      .select('id, cliente_id, pontos_resgatados')
      .eq('agendamento_id', agendamentoId)
    if (!comandas || !comandas.length) return { estornadas: 0, pontos_devolvidos: 0 }

    for (const c of comandas) {
      // 1) devolve os pontos resgatados nesta comanda (se houver) antes de excluir
      if (c.cliente_id && (c.pontos_resgatados || 0) > 0) {
        const { data: cart } = await supabaseAdmin.from('carteira_pontos')
          .select('id,saldo').eq('cliente_id', c.cliente_id).single()
        if (cart) {
          await supabaseAdmin.from('carteira_pontos')
            .update({ saldo: (cart.saldo || 0) + c.pontos_resgatados }).eq('id', cart.id)
          pontosDevolvidos += c.pontos_resgatados
        }
      }
      // 2) devolve ao estoque o que esta comanda tinha baixado (venda desfeita)
      await sincronizarBaixaComanda(c.id, { zerar: true })
      await creditarPontosComanda(c.id, { zerar: true })
      // 3) apaga a comanda (tira do caixa e do faturamento)
      const { error: eDel } = await supabaseAdmin.from('comandas').delete().eq('id', c.id)
      if (!eDel) estornadas++
    }
  } catch (e) {
    console.error('[estornarComandasDoAgendamento]', e.message)
  }
  return { estornadas, pontos_devolvidos: pontosDevolvidos }
}

// ============================================================
// AUTORIZAÇÃO DO GERENTE — senha que libera ações sensíveis do caixa
// ============================================================
// O gestor (gerente/proprietário) logado define/atualiza a PRÓPRIA senha.
router.post('/autorizacao/definir', autenticar, ADM_GER, async (req, res) => {
  try {
    const senha = String(req.body.senha || '')
    if (senha.length < 4) {
      return res.status(400).json({ erro: 'A senha de autorização precisa ter ao menos 4 caracteres.' })
    }
    const hash = await bcrypt.hash(senha, 10)
    const { error } = await supabaseAdmin
      .from('colaboradores').update({ senha_autorizacao: hash }).eq('id', req.usuario.id)
    if (error) throw error
    return res.json({ ok: true })
  } catch (err) {
    console.error('[autorizacao/definir]', err.message)
    return res.status(500).json({ erro: 'Erro ao salvar senha de autorização' })
  }
})

// Diz se o gestor logado já tem senha de autorização definida.
router.get('/autorizacao/status', autenticar, async (req, res) => {
  try {
    const { data } = await supabaseAdmin
      .from('colaboradores').select('senha_autorizacao').eq('id', req.usuario.id).single()
    return res.json({ definida: !!(data && data.senha_autorizacao) })
  } catch (err) {
    return res.json({ definida: false })
  }
})

// ITEM 8 — troca da PRÓPRIA senha de LOGIN (qualquer usuário logado).
// Exige a senha atual pra confirmar identidade.
router.post('/minha-senha/login', autenticar, async (req, res) => {
  try {
    const atual = String(req.body.senha_atual || '')
    const nova  = String(req.body.senha_nova || '')
    if (nova.length < 4) return res.status(400).json({ erro: 'A nova senha precisa ter ao menos 4 caracteres.' })

    const { data: colab } = await supabaseAdmin
      .from('colaboradores').select('email, user_id, senha_hash').eq('id', req.usuario.id).single()
    if (!colab) return res.status(404).json({ erro: 'Usuário não encontrado.' })
    if (!colab.user_id || !colab.email) {
      return res.status(400).json({ erro: 'Cadastro sem login configurado. Peça ao administrador para redefinir.' })
    }

    // O login usa o Supabase Auth — então a senha atual é conferida lá (não no senha_hash antigo).
    const { supabase } = require('../config/supabase')
    const { error: signErr } = await supabase.auth.signInWithPassword({
      email: String(colab.email).toLowerCase().trim(), password: atual
    })
    if (signErr) return res.status(403).json({ erro: 'Senha atual incorreta.' })

    // Troca a senha NO AUTH (fonte de verdade do login).
    const { error: updErr } = await supabaseAdmin.auth.admin.updateUserById(colab.user_id, { password: nova })
    if (updErr) throw updErr

    // Mantém o hash local em sincronia (não é usado pelo login, mas evita divergência).
    const hash = await bcrypt.hash(nova, 10)
    await supabaseAdmin.from('colaboradores').update({ senha_hash: hash }).eq('id', req.usuario.id)

    return res.json({ ok: true })
  } catch (err) {
    console.error('[minha-senha/login]', err.message)
    return res.status(500).json({ erro: 'Erro ao alterar senha de login' })
  }
})


// ============================================================
// VALE PIX
// ============================================================
router.post('/vales-pix', autenticar, exigirPerfil('proprietario', 'gerente', 'caixa'), async (req, res) => {
  try {
    const { colaborador_id, valor, descricao } = req.body

    // Vale PIX: qualquer operador autorizado (inclui caixa) registra livremente.
    const autorizador = { id: req.usuario.id, nome: req.usuario.nome }

    const { data: colab } = await supabaseAdmin.from('colaboradores').select('id,unidade_id,saldo_vales_pix,nome').eq('id', colaborador_id).single()
    if (!colab) return res.status(404).json({ erro: 'Colaborador não encontrado' })

    // ANTI-DUPLICADO: mesmo barbeiro + mesmo valor + mesma descrição nos últimos 60s = clique repetido
    {
      const desde = new Date(Date.now() - 60 * 1000).toISOString()
      const { data: recentes } = await supabaseAdmin.from('vales_pix')
        .select('id, valor, descricao, criado_em').eq('colaborador_id', colaborador_id).gte('criado_em', desde)
      const igual = (recentes || []).find(r => Math.abs((parseFloat(r.valor) || 0) - (parseFloat(valor) || 0)) < 0.005 && String(r.descricao || '') === String(descricao || ''))
      if (igual) return res.status(201).json(igual)
    }

    const { data, error } = await supabaseAdmin.from('vales_pix').insert({
      colaborador_id, valor, descricao,
      unidade_id: colab.unidade_id,
      criado_por: req.usuario.colaborador_id || req.usuario.id,
      status: 'pendente'
    }).select().single()
    if (error) throw error

    // Atualiza saldo de vales do barbeiro
    await supabaseAdmin.from('colaboradores').update({
      saldo_vales_pix: (parseFloat(colab.saldo_vales_pix) || 0) + parseFloat(valor)
    }).eq('id', colaborador_id)

    return res.status(201).json(data)
  } catch (err) {
    console.error('[vales-pix]', err)
    return res.status(500).json({ erro: 'Erro ao registrar vale PIX' })
  }
})

router.get('/vales-pix', autenticar, ADM_GER, async (req, res) => {
  try {
    const { colaborador_id, status } = req.query
    let q = supabaseAdmin.from('vales_pix').select('*,colaboradores(nome),criador:criado_por(nome)').order('criado_em', { ascending: false })
    if (colaborador_id) q = q.eq('colaborador_id', colaborador_id)
    if (status) q = q.eq('status', status)
    const { data } = await q
    return res.json(data || [])
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao buscar vales PIX' })
  }
})

// ============================================================
// VALE NORMAL (consumo do funcionário):
//   - soma no MESMO saldo do barbeiro (saldo_vales_pix)
//   - lança SAÍDA no caixa da unidade (caixa_retiradas)
//   - BAIXA o estoque dos produtos do vale (movimentacoes_estoque tipo 'saida')
// body: { colaborador_id, valor, itens:[{produto_id,nome,valor,qtd}], senha_gerente }
// ============================================================
router.post('/vales', autenticar, exigirPerfil('proprietario','gerente','caixa'), async (req, res) => {
  try {
    const { colaborador_id, itens } = req.body
    if (!colaborador_id) return res.status(400).json({ erro: 'Selecione o colaborador' })

    // Vale de funcionário: qualquer operador autorizado (inclui caixa) registra livremente.
    // O responsável é o próprio usuário logado.
    const autorizador = { id: req.usuario.id, nome: req.usuario.nome }

    const lista = Array.isArray(itens) ? itens : []
    // total recalculado no servidor (não confia no total do front)
    const valor = lista.reduce((s, it) => s + (parseFloat(it.valor) || 0) * (parseInt(it.qtd) || 1), 0)
    if (!valor || valor <= 0) return res.status(400).json({ erro: 'O vale precisa ter ao menos um item com valor.' })

    const { data: colab } = await supabaseAdmin
      .from('colaboradores').select('id,unidade_id,saldo_vales_pix,nome')
      .eq('id', colaborador_id).single()
    if (!colab) return res.status(404).json({ erro: 'Colaborador não encontrado' })
    const unidade_id = colab.unidade_id
    // Estoque sai de ONDE O PRODUTO ESTÁ = unidade de quem está lançando (importante p/
    // barbeiro transferido: o consumo acontece na unidade antiga, não na nova dele).
    // Proprietário (sem unidade fixa) cai na unidade do colaborador.
    const unidade_estoque = req.usuario.unidade_id || colab.unidade_id

    // ANTI-DUPLICADO: clique repetido no "Registrar vale" (internet lenta) mandava o mesmo
    // vale 2-3 vezes. Se já existe um vale IGUAL (mesmo barbeiro, mesmo valor, mesmos itens)
    // lançado nos últimos 60s, devolve o que já existe e não grava outro.
    {
      const desde = new Date(Date.now() - 60 * 1000).toISOString()
      const { data: recentes } = await supabaseAdmin.from('vales')
        .select('id, valor, itens').eq('colaborador_id', colaborador_id).gte('criado_em', desde)
      const assin = v => JSON.stringify((Array.isArray(v) ? v : []).map(it => [it.produto_id || it.nome || '', parseInt(it.qtd) || 1, parseFloat(it.valor) || 0]))
      const igual = (recentes || []).find(r => Math.abs((parseFloat(r.valor) || 0) - valor) < 0.005 && assin(r.itens) === assin(lista))
      if (igual) return res.status(200).json({ ok: true, vale: igual, duplicado_ignorado: true })
    }

    // 1) registra o vale
    const { data: vale, error: eVale } = await supabaseAdmin.from('vales').insert({
      colaborador_id,
      unidade_id,
      valor,
      itens: lista,
      criado_por: req.usuario.colaborador_id || req.usuario.id,
      status: 'pendente',
    }).select().single()
    if (eVale) throw eVale

    // (Vale de funcionário NÃO gera saída de caixa — o valor é descontado da
    //  comissão do funcionário, não sai dinheiro do caixa. Só registra o vale,
    //  soma no saldo dele e baixa o estoque.)

    // 3) soma no saldo do barbeiro (mesmo saldo do PIX)
    try {
      await supabaseAdmin.from('colaboradores').update({
        saldo_vales_pix: (parseFloat(colab.saldo_vales_pix) || 0) + valor
      }).eq('id', colaborador_id)
    } catch (e) { console.error('[vales] saldo:', e.message) }

    // 4) baixa de estoque (só itens com produto_id)
    const movs = lista
      .filter(it => it.produto_id)
      .map(it => ({
        produto_id:     it.produto_id,
        unidade_id:     unidade_estoque,
        tipo:           'saida_consumo',
        quantidade:     parseInt(it.qtd) || 1,
        valor_unitario: parseFloat(it.valor) || 0,
        responsavel_id: req.usuario.id,
        observacao:     'Vale funcionário — ' + (colab.nome || ''),
      }))
    if (movs.length) {
      const { error: eVale } = await supabaseAdmin.from('movimentacoes_estoque').insert(movs)
      if (eVale) console.error('[vales] baixa estoque:', vale && vale.id, eVale.message)
    }

    return res.status(201).json({ ok: true, vale, baixou_estoque: movs.length })
  } catch (err) {
    console.error('[vales]', err.message)
    return res.status(500).json({ erro: 'Erro ao registrar vale: ' + err.message })
  }
})

// ============================================================
// GET /vales/meus — consumo do PRÓPRIO colaborador logado (tela de consumo do bar)
// Qualquer colaborador autenticado vê só o que é dele. Retorna total gasto,
// total do mês, saldo e a lista de vales (com os itens).
// ============================================================
router.get('/vales/meus', autenticar, async (req, res) => {
  try {
    const meuId = req.usuario && req.usuario.id
    if (!meuId) return res.status(400).json({ erro: 'Usuário sem identificação.' })
    const { data: vales } = await supabaseAdmin.from('vales')
      .select('id, valor, itens, status, criado_em, unidade_id, fechamento_id')
      .eq('colaborador_id', meuId)
      .order('criado_em', { ascending: false })
      .limit(500)
    const lista = vales || []
    const round2 = n => Math.round((parseFloat(n) || 0) * 100) / 100
    const total = lista.reduce((s, v) => s + (parseFloat(v.valor) || 0), 0)
    const ymNow = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 7)
    const totalMes = lista
      .filter(v => String(v.criado_em || '').slice(0, 7) === ymNow)
      .reduce((s, v) => s + (parseFloat(v.valor) || 0), 0)
    const [rColab, rPix] = await Promise.all([
      supabaseAdmin.from('colaboradores').select('nome, saldo_vales_pix').eq('id', meuId).single(),
      // #6: vales em dinheiro/PIX (adiantamentos) também aparecem pro colaborador
      supabaseAdmin.from('vales_pix').select('id, valor, descricao, status, criado_em, fechamento_id')
        .eq('colaborador_id', meuId).order('criado_em', { ascending: false }).limit(300),
    ])
    const colab = rColab.data
    const pix = (rPix && rPix.data) || []
    const doMes = v => String(v.criado_em || '').slice(0, 7) === ymNow
    const pendente = v => !v.fechamento_id && v.status !== 'quitado'
    const soma = arr => arr.reduce((s, v) => s + (parseFloat(v.valor) || 0), 0)
    const adiantMes = soma(pix.filter(doMes))
    // "a descontar no próximo fechamento" = mesma regra da tela de comissões
    const aDescontar = soma(lista.filter(pendente)) + soma(pix.filter(pendente))
    return res.json({
      colaborador: (colab && colab.nome) || null,
      saldo_vales_pix: round2(colab && colab.saldo_vales_pix),
      total_consumo: round2(total),
      total_mes: round2(totalMes),              // consumo de produtos (bar/comanda) no mês
      adiantamentos_mes: round2(adiantMes),     // vales PIX/dinheiro no mês
      consumo_total_mes: round2(totalMes + adiantMes),
      a_descontar: round2(aDescontar),
      quantidade: lista.length,
      vales: lista,
      adiantamentos: pix
    })
  } catch (e) {
    console.error('[vales/meus]', e.message)
    return res.status(500).json({ erro: 'Erro ao carregar seu consumo' })
  }
})

// ============================================================
// REABRIR COMANDA (senha do gerente)
// ============================================================
router.post('/comandas/:id/reabrir', autenticar, async (req, res) => {
  try {
    const { senha_gerente, motivo } = req.body
    const { id } = req.params
    if (!motivo || !String(motivo).trim()) {
      return res.status(400).json({ erro: 'Informe o motivo da reabertura.' })
    }

    // Quem autoriza? O próprio gestor logado, OU alguém via senha de autorização.
    let autorizador = null
    if (['gerente', 'proprietario'].includes(req.usuario.perfil)) {
      autorizador = { id: req.usuario.id, nome: req.usuario.nome }
    } else {
      autorizador = await validarSenhaAutorizacao(senha_gerente)
      if (!autorizador) {
        return res.status(403).json({ erro: 'Senha de autorização inválida.' })
      }
    }

    // Reabre a comanda
    const { error } = await supabaseAdmin.from('comandas')
      .update({ status: 'aberta', status_pagamento: 'aberta' }).eq('id', id)
    if (error) throw error
    // Desfaz o plano que ela tinha renovado; ao finalizar de novo, renova outra vez.
    await require('./comandas').desfazerPlanoDaComanda(id, { restaurarPendente: true })

    // SYNC comanda↔agendamento: se a comanda é de um agendamento CONCLUÍDO, volta ele
    // para reaberto também (senão a agenda continua mostrando "concluído" com a comanda aberta).
    try {
      const { data: cmd } = await supabaseAdmin.from('comandas')
        .select('agendamento_id').eq('id', id).single()
      if (cmd && cmd.agendamento_id) {
        await supabaseAdmin.from('agendamentos')
          .update({ status: 'agendado' }).eq('id', cmd.agendamento_id).eq('status', 'concluido')
      }
    } catch (eSync) { console.error('[reabrir sync agendamento]', eSync.message) }

    // Registra log: quem autorizou + motivo
    await supabaseAdmin.from('log_reaberturas').insert({
      comanda_id: id, gerente_id: autorizador.id, motivo: motivo
    })

    return res.json({ ok: true, autorizado_por: autorizador.nome })
  } catch (err) {
    console.error('[reabrir]', err.message)
    return res.status(500).json({ erro: 'Erro ao reabrir comanda' })
  }
})

// ============================================================
// FOLGAS
// ============================================================
router.get('/folgas', autenticar, async (req, res) => {
  try {
    const { colaborador_id, unidade_id, mes } = req.query
    let q = supabaseAdmin.from('folgas').select('*,colaboradores(nome,unidades(nome))').order('data_folga')
    if (colaborador_id) q = q.eq('colaborador_id', colaborador_id)
    if (unidade_id)     q = q.eq('unidade_id', unidade_id)
    if (mes)            q = q.gte('data_folga', mes + '-01').lte('data_folga', mes + '-31')
    const { data } = await q
    return res.json(data || [])
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao buscar folgas' })
  }
})

router.post('/folgas', autenticar, async (req, res) => {
  try {
    const { colaborador_id, data_folga, periodo, obs } = req.body
    const { data: colab } = await supabaseAdmin.from('colaboradores').select('id,unidade_id,perfil').eq('user_id', req.usuario.id).single()

    // Barbeiro só pode pedir folga para si mesmo; gerente/admin pode para qualquer um
    const target_id = ['gerente','proprietario'].includes(colab?.perfil) ? (colaborador_id || colab.id) : colab.id
    const { data: target } = await supabaseAdmin.from('colaboradores').select('unidade_id').eq('id', target_id).single()

    const { data, error } = await supabaseAdmin.from('folgas').insert({
      colaborador_id: target_id,
      unidade_id: target.unidade_id,
      data_folga, periodo: periodo || 'dia_todo',
      status: ['gerente','proprietario'].includes(colab?.perfil) ? 'aprovada' : 'solicitada',
      aprovado_por: ['gerente','proprietario'].includes(colab?.perfil) ? colab.id : null,
      obs
    }).select().single()
    if (error) throw error
    return res.status(201).json(data)
  } catch (err) {
    console.error('[folgas]', err)
    return res.status(500).json({ erro: 'Erro ao registrar folga' })
  }
})

router.delete('/folgas/:id', autenticar, ADM_GER, async (req, res) => {
  try {
    await supabaseAdmin.from('folgas').update({ status: 'cancelada' }).eq('id', req.params.id)
    return res.json({ ok: true })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao cancelar folga' })
  }
})

// Desbloquear agenda (folga): periodo 'dia_todo' cancela a folga; 'manha'/'tarde'
// liberam só aquele período, deixando o oposto ainda bloqueado.
router.post('/folgas/desbloquear', autenticar, ADM_GER, async (req, res) => {
  try {
    const { colaborador_id, data_folga, periodo } = req.body
    const { data: folgas } = await supabaseAdmin.from('folgas')
      .select('id, periodo')
      .eq('colaborador_id', colaborador_id).eq('data_folga', data_folga).eq('status', 'aprovada')
    if (!folgas || !folgas.length) return res.json({ ok: true })   // nada a desbloquear

    // Dia todo (ou sem período) → cancela todas as folgas do dia
    if (!periodo || periodo === 'dia_todo') {
      await supabaseAdmin.from('folgas').update({ status: 'cancelada' })
        .eq('colaborador_id', colaborador_id).eq('data_folga', data_folga).eq('status', 'aprovada')
      return res.json({ ok: true })
    }

    // Período específico → libera só ele, mantém o oposto bloqueado
    for (const f of folgas) {
      let blocked = (f.periodo === 'dia_todo') ? ['manha', 'tarde'] : [f.periodo]
      blocked = blocked.filter(p => p !== periodo)
      if (blocked.length === 0) {
        await supabaseAdmin.from('folgas').update({ status: 'cancelada' }).eq('id', f.id)
      } else {
        await supabaseAdmin.from('folgas').update({ periodo: blocked.length === 2 ? 'dia_todo' : blocked[0] }).eq('id', f.id)
      }
    }
    return res.json({ ok: true })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao desbloquear agenda' })
  }
})

// ============================================================
// TEMPO DE SERVIÇO POR BARBEIRO
// ============================================================
router.get('/colaboradores/:id/tempos-servico', autenticar, async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('colaborador_servico_tempo')
      .select('*,servicos(id,nome,duracao_min)').eq('colaborador_id', req.params.id)
    return res.json(data || [])
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao buscar tempos' })
  }
})

router.post('/colaboradores/:id/tempos-servico', autenticar, ADM_GER, async (req, res) => {
  try {
    const { servico_id, duracao_min } = req.body
    const { data, error } = await supabaseAdmin.from('colaborador_servico_tempo')
      .upsert({ colaborador_id: req.params.id, servico_id, duracao_min, atualizado_em: new Date().toISOString() },
              { onConflict: 'colaborador_id,servico_id' }).select().single()
    if (error) throw error
    return res.json(data)
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao salvar tempo' })
  }
})

// ============================================================
// GATILHOS DE COMISSÃO
// ============================================================
router.get('/gatilhos-comissao', autenticar, async (req, res) => {
  try {
    const [sv, pd] = await Promise.all([
      supabaseAdmin.from('gatilhos_comissao_servico').select('*').eq('ativo', true).order('faturamento_min'),
      supabaseAdmin.from('gatilhos_comissao_produto').select('*').eq('ativo', true).order('qtd_min')
    ])
    return res.json({ servicos: sv.data || [], produtos: pd.data || [] })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao buscar gatilhos' })
  }
})

router.get('/comissao/:colaborador_id', autenticar, async (req, res) => {
  try {
    const { mes } = req.query // formato: YYYY-MM-01
    const mesDate = mes || new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().split('T')[0]
    const { data, error } = await supabaseAdmin.rpc('calcular_comissao', {
      p_colaborador_id: req.params.colaborador_id,
      p_mes: mesDate
    })
    if (error) throw error
    return res.json(data)
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao calcular comissão' })
  }
})

// ============================================================
// UNIFICAÇÃO DE COMANDAS POR CLIENTE
// ============================================================
router.get('/comandas/cliente/:cliente_id/ativa', autenticar, async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('comandas')
      .select('*,comanda_itens(*)')
      .eq('cliente_id', req.params.cliente_id)
      .in('status', ['aberta','em_atendimento'])
      .order('criado_em', { ascending: false })
      .limit(1)
      .single()
    return res.json(data || null)
  } catch (err) {
    return res.json(null)
  }
})

router.post('/comandas/:id/unificar', autenticar, async (req, res) => {
  try {
    const { comanda_origem_id } = req.body
    // Move itens da comanda avulsa para a comanda do agendamento
    const { data: itens } = await supabaseAdmin.from('comanda_itens')
      .select('*').eq('comanda_id', comanda_origem_id)
    if (itens && itens.length) {
      await supabaseAdmin.from('comanda_itens').upsert(
        itens.map(i => ({ ...i, id: undefined, comanda_id: req.params.id }))
      )
    }
    // Fecha a comanda avulsa
    await supabaseAdmin.from('comandas').update({ status: 'unificada' }).eq('id', comanda_origem_id)
    return res.json({ ok: true })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao unificar comandas' })
  }
})

// ============================================================
// AGENDAMENTOS — múltiplos serviços e acompanhantes
// ============================================================
router.post('/agendamentos', autenticar, async (req, res) => {
  try {
    const { cliente_id, cliente_nome, sem_cadastro, unidade_id } = req.body

    // Aceita formato flat (campos diretos) ou formato itens (array)
    let itens = req.body.itens
    if (!itens || !itens.length) {
      // Tenta montar itens a partir dos campos flat
      const { colaborador_id, servico_id, data_hora_ini, nome_acompanhante } = req.body
      if (!colaborador_id || !servico_id || !unidade_id || !data_hora_ini) {
        return res.status(400).json({ erro: 'Campos obrigatórios: colaborador_id, servico_id, unidade_id, data_hora_ini' })
      }
      itens = [{ colaborador_id, servico_id, data_hora_ini, nome_acompanhante }]
    }

    const inserted = []
    for (const item of itens) {
      // Busca tempo do serviço para esse barbeiro
      const { data: tempo } = await supabaseAdmin.from('colaborador_servico_tempo')
        .select('duracao_min').eq('colaborador_id', item.colaborador_id).eq('servico_id', item.servico_id).single()
      const { data: servico } = await supabaseAdmin.from('servicos').select('duracao_min,valor,nome').eq('id', item.servico_id).single()
      const duracao = tempo?.duracao_min || servico?.duracao_min || 30

      const ini = new Date(item.data_hora_ini)
      const fim = new Date(ini.getTime() + duracao * 60000)

      const { data, error } = await supabaseAdmin.from('agendamentos').insert({
        cliente_id, unidade_id,
        cliente_nome: cliente_nome || null,
        colaborador_id: item.colaborador_id,
        servico_id: item.servico_id,
        data_hora_ini: ini.toISOString(),
        data_hora_fim: fim.toISOString(),
        nome_acompanhante: item.nome_acompanhante || null,
        valor: servico?.valor || 0,
        encaixe: !!(item.encaixe || req.body.encaixe),
        status: 'agendado'
      }).select().single()
      if (error) throw error
      inserted.push(data)
      // Push pro barbeiro: agendamento pra HOJE (fuso SP) criado por outra pessoa.
      try {
        const ymdSP = (x) => new Date(new Date(x).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10)
        const ehHoje = ymdSP(ini) === ymdSP(Date.now())
        const criadoPeloProprio = (req.usuario.perfil === 'colaborador' && req.usuario.id === item.colaborador_id)
        if (ehHoje && !criadoPeloProprio) {
          const hora = new Date(ini.getTime() - 3 * 3600 * 1000).toISOString().slice(11, 16)
          const quem = cliente_nome || 'Cliente'
          enviarPushParaColaborador(item.colaborador_id, {
            titulo: '📅 Novo agendamento hoje',
            corpo:  hora + ' — ' + quem + (servico && servico.nome ? ' · ' + servico.nome : ''),
            url:    '/app1989-dashboard',
            tag:    'ag-' + data.id
          }).catch(() => {})
        }
      } catch (e) { console.error('[push agendamento novos]', e.message) }
    }
    return res.status(201).json(inserted)
  } catch (err) {
    console.error('[agendamentos]', err)
    return res.status(500).json({ erro: 'Erro ao criar agendamentos' })
  }
})

// Verificar disponibilidade considerando tempo do barbeiro
router.get('/agendamentos/disponibilidade', autenticar, async (req, res) => {
  try {
    const { colaborador_id, servico_id, data } = req.query
    const inicio = data + 'T00:00:00Z'
    const fim    = data + 'T23:59:59Z'

    // Busca agendamentos do dia
    const { data: agends } = await supabaseAdmin.from('agendamentos')
      .select('data_hora_ini,data_hora_fim').eq('colaborador_id', colaborador_id)
      .gte('data_hora_ini', inicio).lte('data_hora_ini', fim)
      .not('status', 'in', '("cancelado","nao_compareceu")')

    // Busca folga do dia
    const { data: folga } = await supabaseAdmin.from('folgas')
      .select('id,periodo').eq('colaborador_id', colaborador_id).eq('data_folga', data)
      .eq('status', 'aprovada').single()

    // Tempo do serviço para esse barbeiro
    const { data: tempo } = await supabaseAdmin.from('colaborador_servico_tempo')
      .select('duracao_min').eq('colaborador_id', colaborador_id).eq('servico_id', servico_id).single()
    const { data: servico } = await supabaseAdmin.from('servicos').select('duracao_min').eq('id', servico_id).single()
    const duracao = tempo?.duracao_min || servico?.duracao_min || 30

    return res.json({
      ocupados: agends || [],
      folga: folga || null,
      duracao_servico: duracao
    })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao verificar disponibilidade' })
  }
})

// ============================================================
// CASHBACK — pontos por serviço
// ============================================================
// GET /cashback/saldo/:cliente_id — saldo de pontos do cliente (carteira)
router.get('/cashback/saldo/:cliente_id', autenticar, async (req, res) => {
  try {
    const { cliente_id } = req.params
    if (!cliente_id) return res.json({ saldo: 0, total_acumulado: 0 })
    const { data } = await supabaseAdmin.from('carteira_pontos')
      .select('saldo,total_acumulado').eq('cliente_id', cliente_id).single()
    return res.json({
      saldo: (data && data.saldo) ? data.saldo : 0,
      total_acumulado: (data && data.total_acumulado) ? data.total_acumulado : 0
    })
  } catch (err) {
    return res.json({ saldo: 0, total_acumulado: 0 })
  }
})

// POST /cashback/resgatar — debita pontos do cliente (usados como desconto em produtos).
// body: { cliente_id, comanda_id?, pontos }. Revalida tudo no servidor (30 pts = R$1).
// Resgate de pontos: 25 pts = R$1 (150 pts = R$6), máx 150 pts por unidade de produto.
const PTS_POR_REAL = 25
router.post('/cashback/resgatar', autenticar, async (req, res) => {
  try {
    const { cliente_id, comanda_id } = req.body || {}
    let pontos = parseInt(req.body && req.body.pontos) || 0
    if (!cliente_id || pontos <= 0) return res.json({ pontos_usados: 0 })
    pontos = Math.floor(pontos / PTS_POR_REAL) * PTS_POR_REAL   // múltiplo de 25 (150 pts = R$6)
    // sem teto por comanda (mantém o limite por produto + saldo do cliente)
    if (pontos <= 0) return res.json({ pontos_usados: 0 })

    // Trava: se essa comanda já teve resgate, não debita de novo.
    if (comanda_id) {
      const { data: cExist } = await supabaseAdmin.from('comandas')
        .select('pontos_resgatados').eq('id', comanda_id).single()
      if (cExist && (cExist.pontos_resgatados || 0) > 0) {
        return res.json({ pontos_usados: cExist.pontos_resgatados, ja_resgatado: true })
      }
    }

    const { data: carteira } = await supabaseAdmin.from('carteira_pontos')
      .select('id,saldo').eq('cliente_id', cliente_id).single()
    const saldo = (carteira && carteira.saldo) ? carteira.saldo : 0
    if (!carteira || saldo <= 0) return res.json({ pontos_usados: 0 })
    if (pontos > saldo) pontos = Math.floor(saldo / PTS_POR_REAL) * PTS_POR_REAL
    if (pontos <= 0) return res.json({ pontos_usados: 0 })

    await supabaseAdmin.from('carteira_pontos').update({ saldo: saldo - pontos }).eq('id', carteira.id)
    if (comanda_id) {
      await supabaseAdmin.from('comandas').update({ pontos_resgatados: pontos }).eq('id', comanda_id)
    }
    return res.json({ pontos_usados: pontos, saldo_restante: saldo - pontos })
  } catch (err) {
    console.error('[cashback/resgatar]', err.message)
    return res.status(500).json({ erro: 'Erro ao resgatar pontos' })
  }
})

// POST /cashback/definir-resgate — DEFINE o resgate de uma comanda ABERTA (item 2).
// Diferente de /resgatar (que resgata uma vez e trava), esta rota ACERTA o resgate
// pela DIFERENÇA: pode aumentar, diminuir ou zerar a qualquer momento, inclusive
// numa comanda reaberta. Os pontos saem da carteira NA HORA que aplica.
// body: { cliente_id, comanda_id, pontos }  (pontos = valor DESEJADO final, não delta)
// Regras (revalidadas no servidor): múltiplo de 30, 150/produto, 600/comanda,
// limitado pelo saldo (contando o que já estava resgatado nesta comanda).
router.post('/cashback/definir-resgate', autenticar, async (req, res) => {
  try {
    const { cliente_id, comanda_id } = req.body || {}
    if (!cliente_id || !comanda_id) return res.status(400).json({ erro: 'cliente_id e comanda_id são obrigatórios.' })

    let pedido = parseInt(req.body && req.body.pontos) || 0
    if (pedido < 0) pedido = 0
    pedido = Math.floor(pedido / PTS_POR_REAL) * PTS_POR_REAL   // múltiplo de 25 (150 pts = R$6)
    // sem teto por comanda (mantém o limite por produto + saldo do cliente)

    // Quanto já estava resgatado NESTA comanda (X). É o ponto de partida do ajuste.
    const { data: cmd } = await supabaseAdmin.from('comandas')
      .select('id, pontos_resgatados').eq('id', comanda_id).single()
    if (!cmd) return res.status(404).json({ erro: 'Comanda não encontrada.' })
    const jaResgatado = parseInt(cmd.pontos_resgatados) || 0

    // Limite pelos PRODUTOS da comanda: min(150, valor_do_item_em_pts) por produto,
    // somado, com teto de 600. (mesma regra do widget: 30 pts = R$1, máx 150/produto)
    const { data: itens } = await supabaseAdmin.from('itens_comanda')
      .select('tipo, valor_unit, quantidade').eq('comanda_id', comanda_id)
    let limiteProdutos = 0
    for (const it of (itens || [])) {
      if (String(it.tipo || '').toLowerCase() === 'produto') {
        const vUnit = parseFloat(it.valor_unit) || 0
        const qtd = parseInt(it.quantidade) || 1
        limiteProdutos += qtd * Math.min(150, Math.floor(vUnit) * PTS_POR_REAL)   // 150 pts por UNIDADE
      }
    }
    // sem teto por comanda: limiteProdutos = soma dos limites por produto (sem corte de 600)

    // Saldo atual da carteira (S). O disponível REAL para este resgate é S + X,
    // porque devolvemos o que já estava resgatado antes de aplicar o novo valor.
    const { data: carteira } = await supabaseAdmin.from('carteira_pontos')
      .select('id, saldo').eq('cliente_id', cliente_id).single()
    const saldo = (carteira && carteira.saldo != null) ? carteira.saldo : 0
    const disponivel = saldo + jaResgatado

    // Valor final = pedido, cortado pelo limite de produtos E pelo disponível.
    let novo = Math.min(pedido, limiteProdutos)
    novo = Math.min(novo, Math.floor(disponivel / PTS_POR_REAL) * PTS_POR_REAL)
    if (novo < 0) novo = 0

    // Ajuste por diferença: delta sai da carteira (delta>0 debita, delta<0 devolve).
    const delta = novo - jaResgatado

    if (!carteira) {
      // Sem carteira: só pode ficar em 0 (não há de onde debitar).
      await supabaseAdmin.from('comandas').update({ pontos_resgatados: 0 }).eq('id', comanda_id)
      return res.json({ pontos_resgatados: 0, saldo_restante: 0, limite_produtos: limiteProdutos })
    }

    const novoSaldo = saldo - delta   // = saldo - (novo - jaResgatado)
    await supabaseAdmin.from('carteira_pontos').update({ saldo: Math.max(0, novoSaldo) }).eq('id', carteira.id)
    await supabaseAdmin.from('comandas').update({ pontos_resgatados: novo }).eq('id', comanda_id)

    return res.json({
      pontos_resgatados: novo,
      saldo_restante: Math.max(0, novoSaldo),
      limite_produtos: limiteProdutos,
      ajuste: delta
    })
  } catch (err) {
    console.error('[cashback/definir-resgate]', err.message)
    return res.status(500).json({ erro: 'Erro ao definir resgate de pontos' })
  }
})

router.post('/cashback/creditar', autenticar, async (req, res) => {
  try {
    // Desativada: os pontos agora são creditados pelo SERVIDOR ao finalizar a comanda
    // (pontos.js). Telas antigas ainda chamam esta rota; responder 0 evita crédito em dobro.
    if (true) return res.json({ pontos_creditados: 0, via: 'finalizar' })
    const { cliente_id, valor_servicos } = req.body
    const pontos = Math.floor(parseFloat(valor_servicos)) // 1 ponto por R$1

    const { data: carteira } = await supabaseAdmin.from('carteira_pontos')
      .select('id,saldo,total_acumulado').eq('cliente_id', cliente_id).single()

    if (carteira) {
      await supabaseAdmin.from('carteira_pontos').update({
        saldo: carteira.saldo + pontos,
        total_acumulado: carteira.total_acumulado + pontos
      }).eq('id', carteira.id)
    } else {
      await supabaseAdmin.from('carteira_pontos').insert({
        cliente_id, saldo: pontos, total_acumulado: pontos
      })
    }
    return res.json({ pontos_creditados: pontos })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao creditar cashback' })
  }
})

// ============================================================
// POST /cashback/ajustar — ajuste MANUAL de pontos (credita ou debita)
// Uso: corrigir divergências (importação, débito equivocado).
// Exige motivo. Grava histórico com o responsável. Não deixa saldo negativo.
// Acesso: proprietário, gerente e caixa.
// ============================================================
router.post('/cashback/ajustar', autenticar, exigirPerfil('proprietario', 'gerente', 'caixa'), async (req, res) => {
  try {
    const { cliente_id, pontos, motivo } = req.body || {}
    const qtd = parseInt(pontos)
    if (!cliente_id) return res.status(400).json({ erro: 'Cliente não informado.' })
    if (!qtd || isNaN(qtd) || qtd === 0) return res.status(400).json({ erro: 'Informe uma quantidade de pontos diferente de zero.' })
    if (!motivo || !String(motivo).trim()) return res.status(400).json({ erro: 'O motivo é obrigatório.' })

    // saldo atual (cria a carteira se não existir)
    let { data: carteira } = await supabaseAdmin.from('carteira_pontos')
      .select('id,saldo,total_acumulado').eq('cliente_id', cliente_id).maybeSingle()
    if (!carteira) {
      const { data: nova, error: en } = await supabaseAdmin.from('carteira_pontos')
        .insert({ cliente_id, saldo: 0, total_acumulado: 0 }).select('id,saldo,total_acumulado').single()
      if (en) throw en
      carteira = nova
    }

    const saldoAtual = carteira.saldo || 0
    const novoSaldo = saldoAtual + qtd
    // débito não pode deixar negativo
    if (novoSaldo < 0) {
      return res.status(400).json({ erro: `Saldo insuficiente. O cliente tem ${saldoAtual} pontos; não é possível debitar ${Math.abs(qtd)}.` })
    }

    // total_acumulado só sobe quando credita (não desce ao debitar)
    const novoTotal = qtd > 0 ? (carteira.total_acumulado || 0) + qtd : (carteira.total_acumulado || 0)

    const { error: eu } = await supabaseAdmin.from('carteira_pontos')
      .update({ saldo: novoSaldo, total_acumulado: novoTotal, atualizado_em: new Date().toISOString() })
      .eq('id', carteira.id)
    if (eu) throw eu

    // grava no histórico (auditoria): quem, quanto, motivo
    const responsavel = (req.usuario && req.usuario.nome) ? req.usuario.nome : 'sistema'
    const sinal = qtd > 0 ? '+' : ''
    await supabaseAdmin.from('historico_pontos').insert({
      cliente_id,
      tipo: 'ajuste',
      pontos: qtd,
      descricao: `Ajuste manual (${sinal}${qtd}) por ${responsavel}: ${String(motivo).trim()}`,
    }).select('id').maybeSingle()

    return res.json({ ok: true, saldo_anterior: saldoAtual, saldo_novo: novoSaldo, ajuste: qtd })
  } catch (err) {
    console.error('[cashback/ajustar]', err.message)
    return res.status(500).json({ erro: 'Erro ao ajustar pontos: ' + err.message })
  }
})

// GET /cashback/historico/:cliente_id — histórico de movimentações de pontos
router.get('/cashback/historico/:cliente_id', autenticar, exigirPerfil('proprietario', 'gerente', 'caixa'), async (req, res) => {
  try {
    const { cliente_id } = req.params
    if (!cliente_id) return res.json([])
    const { data } = await supabaseAdmin.from('historico_pontos')
      .select('tipo,pontos,descricao,criado_em')
      .eq('cliente_id', cliente_id)
      .order('criado_em', { ascending: false })
      .limit(50)
    return res.json(data || [])
  } catch (err) {
    console.error('[cashback/historico]', err.message)
    return res.json([])
  }
})

router.post('/cashback/resgatar-produto', autenticar, async (req, res) => {
  try {
    const { cliente_id, produto_id } = req.body
    const [carteira, produto] = await Promise.all([
      supabaseAdmin.from('carteira_pontos').select('id,saldo').eq('cliente_id', cliente_id).single(),
      supabaseAdmin.from('produtos').select('nome,pontos_resgate').eq('id', produto_id).single()
    ])
    if (!carteira.data || !produto.data) return res.status(404).json({ erro: 'Cliente ou produto não encontrado' })
    if (!produto.data.pontos_resgate) return res.status(400).json({ erro: 'Produto não tem pontos configurados' })
    if (carteira.data.saldo < produto.data.pontos_resgate) return res.status(400).json({ erro: 'Saldo insuficiente' })

    await supabaseAdmin.from('carteira_pontos').update({
      saldo: carteira.data.saldo - produto.data.pontos_resgate
    }).eq('id', carteira.data.id)

    return res.json({ ok: true, pontos_usados: produto.data.pontos_resgate, saldo_restante: carteira.data.saldo - produto.data.pontos_resgate })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao resgatar produto' })
  }
})

// ============================================================
// ROTAS EXISTENTES MANTIDAS
// ============================================================

// DELETE /agendamentos/:id — remover agendamento (bloqueio)
// ITEM 9 + 5: antes de apagar o agendamento, estorna a comanda ligada
// (devolve os pontos resgatados e tira a comanda do faturamento).
router.delete('/agendamentos/:id', autenticar, async (req, res) => {
  try {
    // Estorna a(s) comanda(s) ligada(s) ANTES de apagar o agendamento.
    // Best-effort: não trava a exclusão se o estorno falhar.
    const estorno = await estornarComandasDoAgendamento(req.params.id)

    const { error } = await supabaseAdmin
      .from('agendamentos').delete().eq('id', req.params.id)
    if (error) throw error
    return res.status(200).json({ ok: true, comandas_estornadas: estorno.estornadas, pontos_devolvidos: estorno.pontos_devolvidos })
  } catch (err) {
    console.error('[DELETE agendamento]', err.message)
    return res.status(500).json({ erro: err.message })
  }
})

// PATCH /agendamentos/:id — atualizar status (cancelar, etc)
// ITEM 9 + 5: quando o status vira "cancelado", estorna a comanda ligada
// (devolve os pontos resgatados e tira a comanda do faturamento).
router.patch('/agendamentos/:id', autenticar, async (req, res) => {
  try {
    const { status } = req.body

    // Se está CANCELANDO o agendamento, estorna a comanda ligada primeiro.
    // Best-effort: não trava o cancelamento se o estorno falhar.
    let estorno = { estornadas: 0, pontos_devolvidos: 0 }
    if (normalizarStatus(status) === 'cancelado') {
      estorno = await estornarComandasDoAgendamento(req.params.id)
    }

    // "Não compareceu": apaga a comanda ABERTA órfã ligada ao agendamento — senão ela
    // fica aberta e TRAVA o fechamento do caixa. NÃO mexe em pontos: comanda de
    // não-comparecimento não tem ponto resgatado (o cliente não consumiu nada). Só 'aberta'.
    if (normalizarStatus(status) === 'nao_compareceu') {
      try {
        await supabaseAdmin.from('comandas').delete()
          .eq('agendamento_id', req.params.id).eq('status', 'aberta')
      } catch (eLimp) { console.error('[PATCH nao_compareceu limpar comanda]', eLimp.message) }
    }

    const { data, error } = await supabaseAdmin
      .from('agendamentos').update({ status }).eq('id', req.params.id).select().single()
    if (error) throw error
    return res.json({ ...data, comandas_estornadas: estorno.estornadas, pontos_devolvidos: estorno.pontos_devolvidos })
  } catch (err) {
    console.error('[PATCH agendamento]', err.message)
    return res.status(500).json({ erro: err.message })
  }
})

// Normaliza o status recebido para comparar "cancelado" com segurança
// (aceita variações de acento/caixa: "Cancelado", "CANCELADO", etc).
function normalizarStatus(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()
}

// POST /agendamentos/:id/reabrir-autorizado — reabre um atendimento concluído.
// Gestor logado autoriza sozinho; caixa precisa da senha de autorização.
router.post('/agendamentos/:id/reabrir-autorizado', autenticar, async (req, res) => {
  try {
    let autorizador = null
    if (['gerente', 'proprietario'].includes(req.usuario.perfil)) {
      autorizador = { id: req.usuario.id, nome: req.usuario.nome }
    } else {
      autorizador = await validarSenhaAutorizacao(req.body.senha)
      if (!autorizador) return res.status(403).json({ erro: 'Senha de autorização inválida.' })
    }
    const { data, error } = await supabaseAdmin
      .from('agendamentos').update({ status: 'agendado' }).eq('id', req.params.id).select().single()
    if (error) throw error
    // SYNC comanda↔agendamento: reabre a comanda finalizada deste agendamento.
    // Sem isso, ao re-finalizar o fluxo cria/finaliza OUTRA comanda e o valor DOBRA no caixa.
    // Deixando a comanda 'aberta', o abrir-comanda/finalizar REUSA a mesma (não duplica).
    try {
      const { data: reab } = await supabaseAdmin.from('comandas')
        .update({ status: 'aberta', status_pagamento: 'aberta' })
        .eq('agendamento_id', req.params.id).eq('status', 'finalizada').select('id')
      for (const c of (reab || [])) await require('./comandas').desfazerPlanoDaComanda(c.id, { restaurarPendente: true })
    } catch (eSync) { console.error('[reabrir-autorizado sync comanda]', eSync.message) }
    return res.json({ ok: true, autorizado_por: autorizador.nome })
  } catch (err) {
    console.error('[reabrir-autorizado]', err.message)
    return res.status(500).json({ erro: 'Erro ao reabrir atendimento' })
  }
})

// POST /agendamentos/:id/corrigir-forma — troca a forma de pagamento de um
// atendimento JÁ finalizado, direto na comanda (sem reabrir, sem duplicar).
// Gestor logado autoriza sozinho; caixa precisa da senha de autorização.
router.post('/agendamentos/:id/corrigir-forma', autenticar, async (req, res) => {
  try {
    const raw = String(req.body.forma || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    let forma = null
    if (raw.includes('din')) forma = 'dinheiro'
    else if (raw.includes('cred')) forma = 'credito'
    else if (raw.includes('deb')) forma = 'debito'
    else if (raw.includes('pix')) forma = 'pix'
    if (!forma) return res.status(400).json({ erro: 'Forma inválida. Use dinheiro, débito, crédito ou pix.' })

    let autorizador = null
    if (['gerente', 'proprietario'].includes(req.usuario.perfil)) {
      autorizador = { id: req.usuario.id, nome: req.usuario.nome }
    } else {
      autorizador = await validarSenhaAutorizacao(req.body.senha)
      if (!autorizador) return res.status(403).json({ erro: 'Senha de autorização inválida.' })
    }

    const { data, error } = await supabaseAdmin
      .from('comandas')
      .update({ forma_pgto: forma })
      .eq('agendamento_id', req.params.id)
      .eq('status', 'finalizada')
      .select('id, total, forma_pgto')
    if (error) throw error
    if (!data || !data.length) return res.status(404).json({ erro: 'Comanda finalizada não encontrada para este atendimento.' })
    return res.json({ ok: true, forma: forma, comandas: data, autorizado_por: autorizador.nome })
  } catch (err) {
    console.error('[corrigir-forma]', err.message)
    return res.status(500).json({ erro: 'Erro ao corrigir forma de pagamento' })
  }
})

// POST /agendamentos/:id/abrir-comanda — cria (ou reaproveita) uma comanda ABERTA
// ligada ao agendamento, já com o serviço-base dentro. A partir daí o widget salva
// tudo na hora (produtos, fichas, zerar do plano). A comanda é finalizada depois.
router.post('/agendamentos/:id/abrir-comanda', autenticar, async (req, res) => {
  try {
    const { data: ag } = await supabaseAdmin
      .from('agendamentos')
      .select('id, colaborador_id, unidade_id, cliente_id, cliente_nome, servico_id, valor')
      .eq('id', req.params.id).single()
    if (!ag) return res.status(404).json({ erro: 'Agendamento não encontrado' })
    // Caixa só pode cobrar/abrir comanda da própria unidade (financeiro é por unidade).
    if (req.usuario.perfil === 'caixa' && req.usuario.unidade_id && ag.unidade_id && ag.unidade_id !== req.usuario.unidade_id) {
      return res.status(403).json({ erro: 'Você só pode cobrar comandas da sua unidade.' })
    }

    // Já existe comanda para este agendamento? Reaproveita (com os itens já salvos).
    const { data: existentes } = await supabaseAdmin.from('comandas')
      .select('id, status, itens_comanda(*)')
      .eq('agendamento_id', ag.id)
      .order('aberta_em', { ascending: false }).limit(1)
    if (existentes && existentes.length) {
      const c = existentes[0]
      return res.json({ comanda_id: c.id, status: c.status, itens: c.itens_comanda || [] })
    }

    // Cria a comanda ABERTA + serviço-base do agendamento.
    const agora = new Date().toISOString()
    const { data: cm, error: eC } = await supabaseAdmin.from('comandas').insert({
      agendamento_id: ag.id, cliente_id: ag.cliente_id || null, cliente_nome: ag.cliente_nome || null,
      colaborador_id: ag.colaborador_id, unidade_id: ag.unidade_id,
      status: 'aberta', aberta_em: agora, observacao: 'Atendimento de agendamento', criado_por: req.usuario.id
    }).select().single()
    if (eC) throw eC

    let nomeServ = 'Serviço'
    if (ag.servico_id) {
      const { data: s } = await supabaseAdmin.from('servicos').select('nome').eq('id', ag.servico_id).single()
      if (s && s.nome) nomeServ = s.nome
    }
    await supabaseAdmin.from('itens_comanda').insert({
      comanda_id: cm.id, tipo: 'servico', servico_id: ag.servico_id || null,
      descricao: nomeServ, quantidade: 1,
      valor_unit: parseFloat(ag.valor) || 0, colaborador_id: ag.colaborador_id || null
    })

    const { data: full } = await supabaseAdmin.from('comandas')
      .select('id, status, itens_comanda(*)').eq('id', cm.id).single()
    return res.status(201).json({ comanda_id: cm.id, status: 'aberta', itens: (full && full.itens_comanda) || [] })
  } catch (err) {
    console.error('[abrir-comanda]', err.message)
    return res.status(500).json({ erro: err.message || 'Erro ao abrir comanda do agendamento' })
  }
})

// POST /agendamentos/:id/finalizar — conclui o atendimento E grava o detalhe dos itens
// (serviço/produto + quantidade) numa comanda ligada, para a comissão por faixa.
// O faturamento continua contando por agendamento.valor (comanda fica com agendamento_id → não duplica).
// O registro dos itens é "best-effort": se falhar, a venda mesmo assim é concluída.
router.post('/agendamentos/:id/finalizar', autenticar, async (req, res) => {
  try {
    const { forma_pgto, desconto = 0, itens } = req.body || {}
    const { data: ag, error: e0 } = await supabaseAdmin
      .from('agendamentos').select('id, colaborador_id, unidade_id, cliente_id, cliente_nome').eq('id', req.params.id).single()
    if (e0 || !ag) return res.status(404).json({ erro: 'Agendamento não encontrado' })
    // Caixa só finaliza/cobra na própria unidade.
    if (req.usuario.perfil === 'caixa' && req.usuario.unidade_id && ag.unidade_id && ag.unidade_id !== req.usuario.unidade_id) {
      return res.status(403).json({ erro: 'Você só pode finalizar comandas da sua unidade.' })
    }

    const lista = Array.isArray(itens) ? itens : []
    const subtotal = lista.reduce((s, it) => s + (parseFloat(it.valor != null ? it.valor : it.valor_unit) || 0) * (parseInt(it.quantidade) || 1), 0)
    const total = Math.max(0, subtotal - parseFloat(desconto || 0))

    // 1) conclui o agendamento (idempotente — NÃO dá erro se já estava concluído)
    //    (a forma de pagamento é guardada na COMANDA, não no agendamento)
    const { error: eflip } = await supabaseAdmin.from('agendamentos')
      .update({ status: 'concluido', valor: total })
      .eq('id', ag.id)
    if (eflip) throw eflip

    // 2) grava o detalhe numa comanda ligada ao agendamento (best-effort).
    //    Só cria se ainda NÃO existe comanda pra esse agendamento (não duplica).
    let comanda_id = null
    try {
      const { data: jaTemComanda } = await supabaseAdmin.from('comandas')
        .select('id, status, colaborador_id, plano_pendente').eq('agendamento_id', ag.id).order('aberta_em', { ascending: false }).limit(1)
      if (jaTemComanda && jaTemComanda.length) {
        comanda_id = jaTemComanda[0].id
        // barbeiro da comanda = barbeiro da agenda (atendimento arrastado para outro barbeiro)
        if (ag.colaborador_id && jaTemComanda[0].colaborador_id !== ag.colaborador_id) {
          try { await require('./comandas').trocarBarbeiroDaComanda(jaTemComanda[0], jaTemComanda[0].colaborador_id, ag.colaborador_id) }
          catch (eB) { console.error('[finalizar] barbeiro:', eB.message) }
        }
        // Comanda já existe (aberta, OU reaberta/corrigida, OU finalizada antes):
        // SEMPRE regrava com os itens atuais do banco. Antes só regravava se estivesse
        // 'aberta' — se o reabrir não tivesse voltado a comanda, a correção era ignorada
        // e ficavam os valores do 1º salvamento (bug #9).
        const { data: its } = await supabaseAdmin.from('itens_comanda')
          .select('valor_unit, quantidade').eq('comanda_id', comanda_id)
        const sub = (its || []).reduce((s, i) => s + (parseFloat(i.valor_unit) || 0) * (parseInt(i.quantidade) || 1), 0)
        const tot = Math.max(0, sub - parseFloat(desconto || 0))
        const pags = (Array.isArray(req.body.pagamentos) && req.body.pagamentos.length) ? req.body.pagamentos : null
        const { error: eUpd } = await supabaseAdmin.from('comandas').update({
          status: 'finalizada', forma_pgto: normalizarForma(forma_pgto), pagamentos: pags,
          subtotal: sub, desconto, total: tot, finalizada_em: new Date().toISOString()
        }).eq('id', comanda_id)
        if (eUpd) throw eUpd
        // alinha o valor do agendamento ao total real dos itens (respeita zerados do plano)
        await supabaseAdmin.from('agendamentos').update({ valor: tot }).eq('id', ag.id)
        // baixa só a diferença (não baixa 2x ao re-finalizar; devolve o que saiu da comanda)
        await sincronizarBaixaComanda(comanda_id, { unidade_id: ag.unidade_id, responsavel_id: ag.colaborador_id })
        await creditarPontosComanda(comanda_id)
      } else if (lista.length) {
        const { data: cm } = await supabaseAdmin.from('comandas').insert({
          agendamento_id: ag.id, cliente_id: ag.cliente_id || null,
          cliente_nome: ag.cliente_nome || null,
          colaborador_id: ag.colaborador_id, unidade_id: ag.unidade_id,
          status: 'finalizada', forma_pgto: normalizarForma(forma_pgto),
          pagamentos: (Array.isArray(req.body.pagamentos) && req.body.pagamentos.length) ? req.body.pagamentos : null,
          subtotal, desconto, total,
          aberta_em: new Date().toISOString(), finalizada_em: new Date().toISOString(),
          observacao: 'Finalização de atendimento', criado_por: req.usuario.id
        }).select().single()
        if (cm) {
          comanda_id = cm.id
          for (const it of lista) {
            const _tl = String(it.tipo || '').toLowerCase()
            const tipo = _tl.indexOf('produto') !== -1 ? 'produto' : (_tl.indexOf('plano') !== -1 ? 'plano' : 'servico')
            const qtd = parseInt(it.quantidade) || 1
            const valor_unit = parseFloat(it.valor != null ? it.valor : it.valor_unit) || 0
            const { error: eIt } = await supabaseAdmin.from('itens_comanda').insert({
              comanda_id: cm.id, tipo, servico_id: it.servico_id || null, produto_id: it.produto_id || null,
              descricao: it.nome || it.descricao || (tipo === 'produto' ? 'Produto' : 'Serviço'),
              quantidade: qtd, valor_unit, colaborador_id: it.colaborador_id || null
            })
            if (eIt) console.error('[finalizar item]', cm.id, eIt.message)
          }
          // baixa pelos itens efetivamente gravados (fonte única)
          await sincronizarBaixaComanda(cm.id, { unidade_id: ag.unidade_id, responsavel_id: ag.colaborador_id })
          await creditarPontosComanda(cm.id)
        }
      }
    } catch (eItens) { console.error('[finalizar itens]', eItens.message) }

    // Plano marcado na comanda: renova/ativa aqui também (antes só pelo outro finalizar)
    let plano_renovado = false
    if (comanda_id) {
      try { plano_renovado = await require('./comandas').aplicarPlanoPendente(comanda_id, normalizarForma(forma_pgto)) }
      catch (ePl) { console.error('[agendamentos/finalizar] plano:', ePl.message) }
    }

    return res.json({ ok: true, agendamento_id: ag.id, comanda_id, total, plano_renovado })
  } catch (err) {
    console.error('[agendamentos/finalizar]', err.message)
    return res.status(500).json({ erro: err.message || 'Erro ao finalizar' })
  }
})

// POST /agendamentos/bloquear — bloqueia a agenda em blocos de 30 min
// Cria UM bloqueio por slot (30 min) entre ini e fim, para que cada horário
// possa ser desbloqueado individualmente. Pula slots que já têm cliente/bloqueio.
router.post('/agendamentos/bloquear', autenticar, async (req, res) => {
  try {
    const { colaborador_id, data_hora_ini, data_hora_fim } = req.body
    if (!colaborador_id || !data_hora_ini || !data_hora_fim) {
      return res.status(400).json({ erro: 'colaborador_id, data_hora_ini e data_hora_fim são obrigatórios' })
    }

    // Unidade do colaborador
    const { data: colab } = await supabaseAdmin
      .from('colaboradores').select('unidade_id').eq('id', colaborador_id).single()
    const unidade_id = colab?.unidade_id || null

    // Serviço qualquer (ativo) só para satisfazer NOT NULL
    const { data: servico } = await supabaseAdmin
      .from('servicos').select('id').eq('ativo', true).limit(1).single()
    if (!servico) return res.status(400).json({ erro: 'Nenhum serviço cadastrado para usar como bloqueio' })

    const ini = new Date(data_hora_ini)
    const fim = new Date(data_hora_fim)
    const STEP_MS = 15 * 60 * 1000
    if (!(fim.getTime() > ini.getTime())) return res.status(400).json({ erro: 'Período inválido' })

    // O que já existe nesse intervalo (não duplica e não atropela cliente).
    // Olha bem antes do início pra pegar atendimento longo que invade o período.
    const { data: existentes } = await supabaseAdmin
      .from('agendamentos')
      .select('data_hora_ini,data_hora_fim,status')
      .eq('colaborador_id', colaborador_id)
      .gte('data_hora_ini', new Date(ini.getTime() - 4 * 60 * 60 * 1000).toISOString())
      .lt('data_hora_ini', fim.toISOString())
      .not('status', 'eq', 'cancelado')

    function ocupado(t) {
      return (existentes || []).some(function (a) {
        const s = new Date(a.data_hora_ini).getTime()
        const e = a.data_hora_fim ? new Date(a.data_hora_fim).getTime() : s + STEP_MS
        return s < t + STEP_MS && e > t // sobreposição
      })
    }

    const linhas = []
    let pulados = 0
    for (let t = ini.getTime(); t < fim.getTime(); t += STEP_MS) {
      if (ocupado(t)) { pulados++; continue }
      linhas.push({
        colaborador_id,
        unidade_id,
        servico_id: servico.id,
        data_hora_ini: new Date(t).toISOString(),
        data_hora_fim: new Date(t + STEP_MS).toISOString(),
        status: 'bloqueado',
        valor: 0
      })
    }

    if (!linhas.length) {
      return res.status(200).json({ ok: true, criados: 0, pulados, msg: 'Todos os horários já estavam ocupados' })
    }

    const { data, error } = await supabaseAdmin.from('agendamentos').insert(linhas).select('id')
    if (error) throw error
    return res.status(201).json({ ok: true, criados: data.length, pulados })
  } catch (err) {
    console.error('[bloquear]', err.message)
    return res.status(500).json({ erro: err.message || 'Erro ao bloquear' })
  }
})

// POST /agendamentos/limpar-bloqueios — apaga de uma vez os bloqueios de um período
// body: { colaboradores: [ids], data_ini: 'YYYY-MM-DD', data_fim: 'YYYY-MM-DD',
//         incluir_folgas: bool, previa: bool }
// Só apaga horários com status 'bloqueado' (nunca cliente). previa=true só conta.
// Proprietário/gerente: qualquer barbeiro. Caixa: barbeiros da própria unidade. Barbeiro: só a própria agenda.
router.post('/agendamentos/limpar-bloqueios', autenticar, async (req, res) => {
  try {
    const b = req.body || {}
    const re = /^\d{4}-\d{2}-\d{2}$/
    let ids = Array.isArray(b.colaboradores) ? b.colaboradores.filter(Boolean) : (b.colaborador_id ? [b.colaborador_id] : [])
    if (!ids.length) return res.status(400).json({ erro: 'Escolha o barbeiro' })
    if (!re.test(b.data_ini || '') || !re.test(b.data_fim || '') || b.data_fim < b.data_ini) return res.status(400).json({ erro: 'Período inválido' })
    const perfil = req.usuario && req.usuario.perfil
    if (perfil === 'caixa') {
      // caixa: qualquer barbeiro da própria unidade
      if (req.usuario.unidade_id) {
        const { data: cs, error: eU } = await supabaseAdmin.from('colaboradores').select('id,unidade_id').in('id', ids)
        if (eU) throw eU
        if ((cs || []).length !== ids.length || (cs || []).some(c => c.unidade_id && c.unidade_id !== req.usuario.unidade_id))
          return res.status(403).json({ erro: 'Você só pode limpar a agenda dos barbeiros da sua unidade' })
      }
    } else if (perfil !== 'proprietario' && perfil !== 'gerente') {
      if (ids.length !== 1 || ids[0] !== req.usuario.id) return res.status(403).json({ erro: 'Você só pode limpar a sua agenda' })
    }
    const dias = (new Date(b.data_fim) - new Date(b.data_ini)) / 86400000
    if (dias > 62) return res.status(400).json({ erro: 'Escolha no máximo 2 meses' })
    const ini = new Date(b.data_ini + 'T00:00:00-03:00').toISOString()
    const fim = new Date(new Date(b.data_fim + 'T00:00:00-03:00').getTime() + 86400000).toISOString()

    const { count: nBloq, error: eC } = await supabaseAdmin.from('agendamentos').select('id', { count: 'exact', head: true })
      .in('colaborador_id', ids).eq('status', 'bloqueado').gte('data_hora_ini', ini).lt('data_hora_ini', fim)
    if (eC) throw eC
    let nFolgas = 0
    if (b.incluir_folgas) {
      const { count } = await supabaseAdmin.from('folgas').select('id', { count: 'exact', head: true })
        .in('colaborador_id', ids).eq('status', 'aprovada').gte('data_folga', b.data_ini).lte('data_folga', b.data_fim)
      nFolgas = count || 0
    }
    if (b.previa) return res.json({ bloqueios: nBloq || 0, folgas: nFolgas })

    const { error: eD } = await supabaseAdmin.from('agendamentos').delete()
      .in('colaborador_id', ids).eq('status', 'bloqueado').gte('data_hora_ini', ini).lt('data_hora_ini', fim)
    if (eD) throw eD
    if (b.incluir_folgas && nFolgas) {
      await supabaseAdmin.from('folgas').update({ status: 'cancelada' })
        .in('colaborador_id', ids).eq('status', 'aprovada').gte('data_folga', b.data_ini).lte('data_folga', b.data_fim)
    }
    return res.json({ ok: true, bloqueios: nBloq || 0, folgas: nFolgas })
  } catch (err) {
    console.error('[limpar-bloqueios]', err.message)
    return res.status(500).json({ erro: 'Erro ao limpar bloqueios' })
  }
})

// ============================================================
// BLOQUEIOS RECORRENTES (vários dias da semana + faixa de horário)
// ============================================================
// POST /agendamentos/bloquear-recorrente
router.post('/agendamentos/bloquear-recorrente', autenticar, ADM_GER, async (req, res) => {
  try {
    const { colaborador_id, dias_semana, hora_ini, hora_fim, data_ini, data_fim, motivo } = req.body
    if (!colaborador_id || !Array.isArray(dias_semana) || !dias_semana.length || !hora_ini || !hora_fim || !data_ini || !data_fim) {
      return res.status(400).json({ erro: 'Preencha barbeiro, dias da semana, horário e período' })
    }
    if (hora_fim <= hora_ini) return res.status(400).json({ erro: 'A hora final deve ser maior que a inicial' })
    if (data_fim < data_ini) return res.status(400).json({ erro: 'A data final deve ser maior ou igual à inicial' })

    const dias = dias_semana.map(Number).filter(d => d >= 0 && d <= 6)
    if (!dias.length) return res.status(400).json({ erro: 'Dias da semana inválidos' })

    const { data: colab } = await supabaseAdmin
      .from('colaboradores').select('unidade_id').eq('id', colaborador_id).single()
    const unidade_id = colab?.unidade_id || null

    const { data: servico } = await supabaseAdmin
      .from('servicos').select('id').eq('ativo', true).limit(1).single()
    if (!servico) return res.status(400).json({ erro: 'Nenhum serviço cadastrado para usar como bloqueio' })

    // grava a REGRA
    const { data: regra, error: er } = await supabaseAdmin.from('bloqueios_recorrentes')
      .insert({ colaborador_id, unidade_id, dias_semana: dias, hora_ini, hora_fim, data_ini, data_fim, motivo: motivo || null, criado_por: (req.usuario && req.usuario.id) || null })
      .select('id').single()
    if (er) throw er
    const grupo = regra.id

    // agendamentos existentes do colaborador no período (para pular ocupados)
    const ini0 = new Date(data_ini + 'T00:00:00-03:00')
    const fim0 = new Date(data_fim + 'T23:59:59-03:00')
    const { data: existentes } = await supabaseAdmin
      .from('agendamentos')
      .select('data_hora_ini,data_hora_fim,status')
      .eq('colaborador_id', colaborador_id)
      .gte('data_hora_ini', new Date(ini0.getTime() - 4 * 60 * 60 * 1000).toISOString())
      .lt('data_hora_ini', new Date(fim0.getTime() + 1000).toISOString())
      .not('status', 'eq', 'cancelado')

    const STEP_MS = 15 * 60 * 1000
    function ocupado(t) {
      return (existentes || []).some(function (a) {
        const s = new Date(a.data_hora_ini).getTime()
        const e = a.data_hora_fim ? new Date(a.data_hora_fim).getTime() : s + STEP_MS
        return s < t + STEP_MS && e > t
      })
    }
    function pad(n) { return String(n).padStart(2, '0') }

    const [hi_h, hi_m] = hora_ini.split(':').map(Number)
    const [hf_h, hf_m] = hora_fim.split(':').map(Number)

    const linhas = []
    let pulados = 0, diasContados = 0
    let cur = new Date(data_ini + 'T12:00:00Z')          // meio-dia UTC = dia de calendário estável
    const last = new Date(data_fim + 'T12:00:00Z')
    while (cur.getTime() <= last.getTime()) {
      const wd = cur.getUTCDay()                          // 0..6 (independente de fuso)
      if (dias.indexOf(wd) !== -1) {
        diasContados++
        const dStr = cur.toISOString().slice(0, 10)
        const start = new Date(dStr + 'T' + pad(hi_h) + ':' + pad(hi_m) + ':00-03:00').getTime()
        const end = new Date(dStr + 'T' + pad(hf_h) + ':' + pad(hf_m) + ':00-03:00').getTime()
        for (let t = start; t < end; t += STEP_MS) {
          if (ocupado(t)) { pulados++; continue }
          linhas.push({
            colaborador_id, unidade_id, servico_id: servico.id,
            data_hora_ini: new Date(t).toISOString(),
            data_hora_fim: new Date(t + STEP_MS).toISOString(),
            status: 'bloqueado', valor: 0, bloqueio_grupo: grupo
          })
        }
      }
      cur = new Date(cur.getTime() + 24 * 60 * 60 * 1000)
    }

    let criados = 0
    for (let i = 0; i < linhas.length; i += 500) {
      const lote = linhas.slice(i, i + 500)
      const { data, error } = await supabaseAdmin.from('agendamentos').insert(lote).select('id')
      if (error) throw error
      criados += data.length
    }
    return res.status(201).json({ ok: true, criados, pulados, dias: diasContados, regra_id: grupo })
  } catch (err) {
    console.error('[bloquear-recorrente]', err.message)
    return res.status(500).json({ erro: err.message || 'Erro ao criar bloqueio recorrente' })
  }
})

// GET /bloqueios-recorrentes — lista as regras
router.get('/bloqueios-recorrentes', autenticar, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('bloqueios_recorrentes')
      .select('*, colaboradores(id,nome)')
      .order('criado_em', { ascending: false })
    if (error) throw error
    return res.json(data || [])
  } catch (err) {
    console.error('[bloqueios-recorrentes:list]', err.message)
    return res.status(500).json({ erro: 'Erro ao listar bloqueios' })
  }
})

// DELETE /bloqueios-recorrentes/:id — remove a regra e desbloqueia os futuros
router.delete('/bloqueios-recorrentes/:id', autenticar, ADM_GER, async (req, res) => {
  try {
    const id = req.params.id
    await supabaseAdmin.from('agendamentos').delete()
      .eq('bloqueio_grupo', id).eq('status', 'bloqueado')
      .gte('data_hora_ini', new Date().toISOString())
    await supabaseAdmin.from('bloqueios_recorrentes').delete().eq('id', id)
    return res.json({ ok: true })
  } catch (err) {
    console.error('[bloqueios-recorrentes:del]', err.message)
    return res.status(500).json({ erro: 'Erro ao remover bloqueio' })
  }
})

// POST /colaboradores — criar novo colaborador
router.post('/colaboradores', autenticar, ADM_GER, async (req, res) => {
  try {
    const { nome, email, whatsapp, perfil, ativo, data_nasc, comissao_pct } = req.body
    if (!nome || !email) return res.status(400).json({ erro: 'Nome e email são obrigatórios' })
    const payload = { nome, email, perfil: perfil||'colaborador', ativo: ativo!==false }
    if (whatsapp)    payload.whatsapp    = whatsapp
    if (data_nasc)   payload.data_nasc   = data_nasc
    if (comissao_pct) payload.comissao_pct = parseFloat(comissao_pct)
    const { data, error } = await supabaseAdmin.from('colaboradores').insert(payload).select().single()
    if (error) { console.error('[POST colaboradores]', error); throw error }
    return res.status(201).json(data)
  } catch (err) {
    console.error('[POST colaboradores] catch:', err.message || err)
    return res.status(500).json({ erro: err.message || 'Erro ao criar colaborador' })
  }
})

// PUT /colaboradores/:id — atualizar colaborador
router.put('/colaboradores/:id', autenticar, ADM_GER, async (req, res) => {
  try {
    const { nome, email, whatsapp, perfil, ativo, data_nasc, comissao_pct } = req.body
    const payload = {}
    if (nome)        payload.nome        = nome
    if (email)       payload.email       = email
    if (whatsapp)    payload.whatsapp    = whatsapp
    if (perfil)      payload.perfil      = perfil
    if (ativo !== undefined) payload.ativo = ativo
    if (data_nasc)   payload.data_nasc   = data_nasc
    if (comissao_pct) payload.comissao_pct = parseFloat(comissao_pct)
    const { data, error } = await supabaseAdmin.from('colaboradores')
      .update(payload).eq('id', req.params.id).select().single()
    if (error) { console.error('[PUT colaboradores]', error); throw error }
    return res.json(data)
  } catch (err) {
    console.error('[PUT colaboradores] catch:', err.message || err)
    return res.status(500).json({ erro: err.message || 'Erro ao atualizar colaborador' })
  }
})

// GET /dashboard/agenda-dia — agenda de qualquer data (estrutura flat)
router.get('/dashboard/agenda-dia', autenticar, async (req, res) => {
  try {
    const { data } = req.query
    const dia = data || new Date().toLocaleString('en-CA', { timeZone: 'America/Sao_Paulo' }).split(',')[0]

    const perfil = req.usuario.perfil
    const unidadeId = req.usuario.unidade_id

    let q = supabaseAdmin.from('vw_agenda_dia')
      .select('id,data_hora_ini,data_hora_fim,status,valor,colaborador_id,colaborador_nome,unidade_id,unidade_nome,cliente_id,cliente_nome,servico_nome,duracao_min,canal_origem')
      .gte('data_hora_ini', dia + 'T00:00:00-03:00')
      .lte('data_hora_ini', dia + 'T23:59:59-03:00')
      .not('status', 'eq', 'cancelado')
      .order('data_hora_ini')

    // Gerente e barbeiro veem APENAS a própria unidade (com todos os barbeiros dela).
    // O "apenas minha agenda" é um filtro visual na tela. Proprietário/caixa veem tudo.
    if ((perfil === 'gerente' || perfil === 'colaborador') && unidadeId) {
      q = q.eq('unidade_id', unidadeId)
    }

    const { data: agenda, error } = await q
    if(error) throw error

    // Busca o flag "encaixe" direto da tabela (a view pode não expor) e monta um Set.
    const ids = (agenda || []).map(a => a.id).filter(Boolean)
    const encaixeSet = new Set()
    if (ids.length) {
      const { data: encs } = await supabaseAdmin
        .from('agendamentos').select('id').eq('encaixe', true).in('id', ids)
      ;(encs || []).forEach(e => encaixeSet.add(e.id))
    }

    // CLIENTE NOVO 🆕 = primeiro agendamento de SEMPRE (nenhum atendimento ANTES deste dia:
    // nem comanda finalizada, nem agendamento concluído, nem AppBarber realizado).
    const cids = [...new Set((agenda || []).map(a => a.cliente_id).filter(Boolean))]
    const novoSet = new Set(cids)   // começa todos como novos; remove quem tem histórico
    if (cids.length) {
      const inicioDia = dia + 'T00:00:00-03:00'
      const [cAnt, aAnt, abAnt] = await Promise.all([
        supabaseAdmin.from('comandas').select('cliente_id')
          .in('cliente_id', cids).eq('status', 'finalizada').lt('finalizada_em', inicioDia),
        supabaseAdmin.from('agendamentos').select('cliente_id')
          .in('cliente_id', cids).eq('status', 'concluido').lt('data_hora_ini', inicioDia),
        supabaseAdmin.from('agenda_appbarber').select('cliente_id')
          .in('cliente_id', cids).eq('tipo', 'agendamento').eq('status', 'realizado').lt('inicio', inicioDia)
      ])
      ;(cAnt.data || []).forEach(c => novoSet.delete(c.cliente_id))
      ;(aAnt.data || []).forEach(a => novoSet.delete(a.cliente_id))
      ;(abAnt.data || []).forEach(a => novoSet.delete(a.cliente_id))
    }

    const flat = (agenda || []).map(a => ({
      id:               a.id,
      data_hora_ini:    a.data_hora_ini,
      data_hora_fim:    a.data_hora_fim,
      status:           a.status,
      valor:            a.valor,
      colaborador_id:   a.colaborador_id,
      colaborador_nome: a.colaborador_nome || null,
      unidade_id:       a.unidade_id || null,
      unidade_nome:     a.unidade_nome || null,
      cliente_id:       a.cliente_id || null,
      cliente_nome:     a.cliente_nome || null,
      servico_nome:     a.servico_nome || null,
      duracao_min:      a.duracao_min || 30,
      canal_origem:     a.canal_origem || null,
      encaixe:          encaixeSet.has(a.id),
      cliente_novo:     !!(a.cliente_id && novoSet.has(a.cliente_id))
    }))

    return res.json(flat)
  } catch(err) {
    console.error('[agenda-dia]', err.message)
    return res.status(500).json({ erro: 'Erro ao buscar agenda' })
  }
})

// GET /unidades
router.get('/unidades', autenticar, async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('unidades').select('id,nome').order('nome')
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

router.get('/servicos', autenticar, async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('servicos').select('*').eq('ativo', true).order('nome')
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

router.get('/produtos', autenticar, async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('produtos').select('*').eq('ativo', true).order('nome')
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

router.get('/colaboradores-todos', autenticar, TODOS, async (req, res) => {
  try {
    const verDemitidos = req.query.demitidos === 'true'   // ?demitidos=true → lista os demitidos
    const { data } = await supabaseAdmin.from('colaboradores')
      .select('id,nome,email,whatsapp,perfil,comissao_pct,foto_url,foto_url_2,ativo,unidade_id,mostrar_sobrenome,demitido_em,is_subgerente,unidades(nome)')
      .eq('ativo', verDemitidos ? false : true).order('nome')
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

// Colaboradores da UNIDADE do usuário logado (folgas, vales — ações operacionais
// que devem ficar restritas à unidade do caixa/gerente). Proprietário vê todas
// (ou filtra por ?unidade_id=). Barbeiro/gerente/caixa: só a própria unidade.
router.get('/colaboradores-minha-unidade', autenticar, async (req, res) => {
  try {
    const u = req.usuario
    const { unidade_id } = req.query
    let q = supabaseAdmin.from('colaboradores')
      .select('id,nome,email,whatsapp,perfil,comissao_pct,foto_url,foto_url_2,ativo,unidade_id,mostrar_sobrenome,unidades(nome)')
      .eq('ativo', true).order('nome')
    if (u.perfil === 'proprietario') {
      if (unidade_id) q = q.eq('unidade_id', unidade_id)
    } else {
      q = q.eq('unidade_id', u.unidade_id)   // caixa/gerente/barbeiro: só a própria
    }
    const { data } = await q
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

router.get('/clientes', autenticar, async (req, res) => {
  try {
    const limit  = parseInt(req.query.limit) || 50
    const offset = parseInt(req.query.offset) || 0
    const busca  = (req.query.q || '').trim()

    console.log('[clientes] busca=', busca, 'limit=', limit)

    let q = supabaseAdmin
      .from('clientes')
      .select('id,nome,email,whatsapp,cpf,ativo,carteira_pontos(saldo)')
      .eq('ativo', true)
      .order('nome')

    if (busca && busca.length >= 2) {
      q = q.or(`nome.ilike.%${busca}%,whatsapp.ilike.%${busca}%`)
    }

    q = q.range(offset, offset + limit - 1)

    const { data, error } = await q
    if (error) throw error
    console.log('[clientes] retornando', data ? data.length : 0, 'resultados')
    return res.json(data || [])
  } catch (err) {
    console.error('[clientes]', err.message)
    return res.status(500).json({ erro: 'Erro ao buscar clientes' })
  }
})

router.get('/colaboradores', autenticar, async (req, res) => {
  try {
    const { unidade_id } = req.query
    let q = supabaseAdmin.from('colaboradores').select('id,nome,perfil,unidade_id').eq('ativo', true).in('perfil', ['colaborador','gerente']).order('nome')
    if (unidade_id) q = q.eq('unidade_id', unidade_id)
    const { data } = await q
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

// PUT /agendamentos/mover
router.put('/agendamentos/mover', autenticar, exigirPerfil('proprietario', 'gerente', 'caixa', 'colaborador'), async (req, res) => {
  try {
    const { agendamento_id, novo_horario, novo_colaborador_id, nova_unidade_id } = req.body
    const updates = {}
    const { data: atual } = await supabaseAdmin.from('agendamentos')
      .select('data_hora_ini,data_hora_fim,status,colaborador_id').eq('id', agendamento_id).single()
    // #11: atendimento FINALIZADO fica travado na grade (reabrir antes de mover)
    if (atual && atual.status === 'concluido') {
      return res.status(409).json({ erro: 'Atendimento finalizado não pode ser movido. Reabra a comanda se precisar.' })
    }
    if (novo_horario) {
      updates.data_hora_ini = novo_horario
      // preserva a duração: desloca o fim junto com o início
      if (atual && atual.data_hora_ini && atual.data_hora_fim) {
        const dur = new Date(atual.data_hora_fim).getTime() - new Date(atual.data_hora_ini).getTime()
        if (dur > 0) updates.data_hora_fim = new Date(new Date(novo_horario).getTime() + dur).toISOString()
      }
    }
    if (novo_colaborador_id) updates.colaborador_id = novo_colaborador_id
    if (nova_unidade_id)     updates.unidade_id = nova_unidade_id
    const { data, error } = await supabaseAdmin.from('agendamentos').update(updates).eq('id', agendamento_id).select().single()
    if (error) throw error
    // Trocou de barbeiro: a comanda já aberta deste atendimento vai junto (comissão certa).
    if (novo_colaborador_id && atual && atual.colaborador_id !== novo_colaborador_id) {
      try {
        const { data: abertas } = await supabaseAdmin.from('comandas')
          .select('id, colaborador_id, plano_pendente').eq('agendamento_id', agendamento_id).neq('status', 'finalizada')
        for (const c of (abertas || [])) await require('./comandas').trocarBarbeiroDaComanda(c, c.colaborador_id, novo_colaborador_id)
      } catch (eC) { console.error('[mover] comanda junto:', eC.message) }
    }
    return res.json(data)
  } catch (err) { return res.status(500).json({ erro: 'Erro ao mover agendamento' }) }
})

// GET /agenda/folgas-hoje
router.get('/agenda/folgas-hoje', autenticar, async (req, res) => {
  try {
    const { unidade_id } = req.query
    const hoje = new Date().toISOString().split('T')[0]
    let q = supabaseAdmin.from('folgas').select('colaborador_id,periodo,colaboradores(id,nome)').eq('data_folga', hoje).eq('status', 'aprovada')
    if (unidade_id) q = q.eq('unidade_id', unidade_id)
    const { data } = await q
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

router.get('/colaboradores-todos', autenticar, TODOS, async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('colaboradores').select('id,nome,email,whatsapp,perfil,comissao_pct,saldo_vales_pix,foto_url,foto_url_2,ativo,unidade_id,unidades(nome)').eq('ativo', true).order('nome')
    return res.json(data || [])
  } catch (err) { return res.status(500).json({ erro: 'Erro' }) }
})

module.exports = router
