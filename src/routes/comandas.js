const express = require('express')
const router = express.Router()
const { supabaseAdmin } = require('../config/supabase')
const { autenticar, exigirPerfil } = require('../middleware/auth')
const { validarSenhaAutorizacao } = require('../middleware/autorizacao')
const { exigirFuncao, podeFuncao } = require('./permissoes')
const { sincronizarBaixaComanda } = require('./estoque-sync')
const { precoConvenio, empresaConvenio, precoServicoCliente } = require('./convenio')
const { creditarPontosComanda } = require('./pontos')

// TRAVA DE CAIXA: nenhum movimento (finalizar, vender, lançar item) pode ocorrer com
// o caixa da unidade FECHADO. Checa se existe sessão 'aberto' para a unidade.
async function caixaAbertoNaUnidade(unidadeId) {
  if (!unidadeId) return false
  const { data } = await supabaseAdmin.from('caixa_sessoes')
    .select('id').eq('status', 'aberto').eq('unidade_id', unidadeId).limit(1)
  return !!(data && data.length)
}
// Descobre a unidade de uma comanda existente (p/ travar item/finalizar).
async function unidadeDaComanda(comandaId) {
  const { data } = await supabaseAdmin.from('comandas').select('unidade_id').eq('id', comandaId).single()
  return data ? data.unidade_id : null
}
const ERRO_CAIXA_FECHADO = { erro: 'Caixa fechado. Abra o caixa da unidade antes de registrar qualquer movimento.' }

// Normaliza a forma de pagamento para os valores que o banco aceita.
function normalizarForma(f) {
  const s = String(f || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (s.includes('din')) return 'dinheiro'
  if (s.includes('cred')) return 'credito'
  if (s.includes('deb')) return 'debito'
  if (s.includes('pix')) return 'pix'
  return 'dinheiro'
}

// Pagamento dividido: [{forma,valor}] só com 2+ formas (valor>0) cuja soma bate
// com o total (±5 centavos). Senão devolve null = forma única (comportamento atual).
function montarPagamentos(pagamentos, totalEsperado) {
  if (!Array.isArray(pagamentos)) return null
  const linhas = pagamentos
    .map(p => ({ forma: normalizarForma(p && p.forma), valor: Math.round((Number(p && p.valor) || 0) * 100) / 100 }))
    .filter(p => p.valor > 0)
  if (linhas.length < 2) return null
  const soma = Math.round(linhas.reduce((s, p) => s + p.valor, 0) * 100) / 100
  if (Math.abs(soma - Number(totalEsperado || 0)) > 0.05) return null
  return linhas
}
function formaPrincipalDe(pags, fallback) {
  if (!pags || !pags.length) return normalizarForma(fallback)
  return pags.reduce((a, b) => (b.valor > a.valor ? b : a)).forma
}

// GET /comandas?unidade_id=xxx&data=2025-05-15&status=aberta
router.get('/', autenticar, exigirPerfil('proprietario','gerente','colaborador','caixa'), async (req, res) => {
  try {
    const { unidade_id, data, status } = req.query
    const u = req.usuario

    // À prova de login antigo: se o token veio SEM unidade, busca a do
    // colaborador no banco (igual o Dashboard faz). Sem isso o caixa/gerente
    // com token velho não enxerga as próprias comandas.
    let unidadeUsuario = u.unidade_id
    if (!unidadeUsuario && u.id && u.perfil !== 'proprietario' && u.perfil !== 'cliente') {
      const { data: col } = await supabaseAdmin
        .from('colaboradores').select('unidade_id').eq('id', u.id).single()
      if (col && col.unidade_id) unidadeUsuario = col.unidade_id
    }

    let query = supabaseAdmin
      .from('comandas')
      .select(`
        id, status, subtotal, desconto, total, forma_pgto, pagamentos, aberta_em, finalizada_em, observacao, colaborador_id, cliente_nome,
        clientes(nome, whatsapp),
        colaboradores!colaborador_id(id, nome, mostrar_sobrenome)
      `)
      .order('aberta_em', { ascending: false })

    if (status)     query = query.eq('status', status)
    if (unidade_id) {
      query = query.eq('unidade_id', unidade_id)
    } else if (u.perfil !== 'proprietario') {
      // Sem unidade resolvida, não filtra por uuid vazio (isso dá erro no banco):
      // devolve lista vazia, sem quebrar.
      if (!unidadeUsuario) return res.json([])
      query = query.eq('unidade_id', unidadeUsuario)
    }

    if (data) {
      const ini = new Date(data + 'T00:00:00-03:00').toISOString()
      const fim = new Date(data + 'T23:59:59-03:00').toISOString()
      query = query.gte('aberta_em', ini).lte('aberta_em', fim)
    } else if (req.query.data_ini || req.query.data_fim) {
      // Período (busca de comandas de outros dias). Usa o começo/fim informado.
      const di = req.query.data_ini || req.query.data_fim
      const df = req.query.data_fim || req.query.data_ini
      const ini = new Date(di + 'T00:00:00-03:00').toISOString()
      const fim = new Date(df + 'T23:59:59-03:00').toISOString()
      query = query.gte('aberta_em', ini).lte('aberta_em', fim)
    }

    if (u.perfil === 'colaborador') query = query.eq('colaborador_id', u.id)

    const { data: rows, error } = await query
    if (error) throw error
    return res.json(rows)
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao buscar comandas: ' + String((err && err.message) || err) })
  }
})

// GET /comandas/resumo-do-agendamento/:agendamento_id
// Resumo leve da comanda FINALIZADA (total + forma de pagamento) para o
// preview ao passar o mouse no agendamento concluído na agenda.
router.get('/resumo-do-agendamento/:agendamento_id', autenticar, async (req, res) => {
  try {
    const { agendamento_id } = req.params
    const { data: rows } = await supabaseAdmin
      .from('comandas')
      .select('id, total, forma_pgto, pagamentos, finalizada_em, status')
      .eq('agendamento_id', agendamento_id)
      .eq('status', 'finalizada')
      .order('finalizada_em', { ascending: false })
      .limit(1)
    const c = (rows && rows[0]) || null
    if (!c) return res.json({ encontrada: false })
    return res.json({
      encontrada: true,
      total: c.total || 0,
      forma_pgto: c.forma_pgto || null,
      pagamentos: c.pagamentos || null,
      finalizada_em: c.finalizada_em || null
    })
  } catch (err) {
    console.error('[comandas/resumo-do-agendamento]', err.message)
    return res.json({ encontrada: false })
  }
})

// GET /comandas/detalhe/:id            -> comanda pelo id
// GET /comandas/detalhe/:id?agendamento=1 -> comanda FINALIZADA do agendamento
// #8: visualizar comanda finalizada (itens, valores, pagamento, barbeiro, cliente)
// pela agenda ou pela lista de comandas do caixa. Somente leitura.
router.get('/detalhe/:id', autenticar, exigirPerfil('proprietario','gerente','caixa','colaborador'), async (req, res) => {
  try {
    let q = supabaseAdmin.from('comandas')
      .select('id, status, agendamento_id, cliente_id, cliente_nome, colaborador_id, unidade_id, subtotal, desconto, total, forma_pgto, pagamentos, aberta_em, finalizada_em, observacao, pontos_resgatados, itens_comanda(id, tipo, descricao, quantidade, valor_unit, colaborador_id, produto_id, servico_id, ficha_bar)')
    if (req.query.agendamento) {
      q = q.eq('agendamento_id', req.params.id).order('finalizada_em', { ascending: false, nullsFirst: false }).limit(1)
    } else {
      q = q.eq('id', req.params.id).limit(1)
    }
    const { data: rows, error } = await q
    if (error) throw error
    const c = rows && rows[0]
    if (!c) return res.status(404).json({ erro: 'Comanda não encontrada para este atendimento.' })
    // barbeiro só vê comanda em que ele atendeu (da comanda ou de algum item)
    if (req.usuario.perfil === 'colaborador') {
      const meu = String(req.usuario.id)
      const participa = String(c.colaborador_id) === meu || (c.itens_comanda || []).some(i => String(i.colaborador_id) === meu)
      if (!participa) return res.status(403).json({ erro: 'Você só pode ver comandas dos seus atendimentos.' })
    }
    // nomes de barbeiros, unidade e cliente
    const colabIds = [...new Set([c.colaborador_id, ...(c.itens_comanda || []).map(i => i.colaborador_id)].filter(Boolean))]
    const [rCols, rUni, rCli] = await Promise.all([
      colabIds.length ? supabaseAdmin.from('colaboradores').select('id, nome').in('id', colabIds) : Promise.resolve({ data: [] }),
      c.unidade_id ? supabaseAdmin.from('unidades').select('nome').eq('id', c.unidade_id).maybeSingle() : Promise.resolve({ data: null }),
      c.cliente_id ? supabaseAdmin.from('clientes').select('id, nome, whatsapp').eq('id', c.cliente_id).maybeSingle() : Promise.resolve({ data: null }),
    ])
    const nome = {}; (rCols.data || []).forEach(x => { nome[x.id] = x.nome })
    return res.json({
      ...c,
      barbeiro: nome[c.colaborador_id] || null,
      unidade: (rUni.data && rUni.data.nome) || null,
      cliente: rCli.data || (c.cliente_nome ? { id: null, nome: c.cliente_nome } : null),
      itens: (c.itens_comanda || []).map(i => ({ ...i, barbeiro: nome[i.colaborador_id] || null })),
      itens_comanda: undefined,
    })
  } catch (err) {
    console.error('[comandas/detalhe]', err.message)
    return res.status(500).json({ erro: 'Erro ao carregar a comanda' })
  }
})

// GET /comandas/aberta-do-agendamento/:agendamento_id
// Recupera a comanda ABERTA de um agendamento (já com os itens salvos), se existir.
// Base da "comanda aberta": ao clicar no agendamento, carrega o que já foi salvo.
router.get('/aberta-do-agendamento/:agendamento_id', autenticar, async (req, res) => {
  try {
    const { agendamento_id } = req.params
    const { data: rows } = await supabaseAdmin
      .from('comandas')
      .select('*, itens_comanda(*)')
      .eq('agendamento_id', agendamento_id)
      .eq('status', 'aberta')
      .order('aberta_em', { ascending: false })
      .limit(1)
    const comanda = (rows && rows[0]) || null
    return res.json({ comanda })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao buscar comanda aberta do agendamento' })
  }
})

// GET /comandas/:id
router.get('/:id', autenticar, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('comandas')
      .select(`
        *, 
        clientes(id, nome, whatsapp),
        colaboradores!colaborador_id(id, nome, mostrar_sobrenome),
        unidades(id, nome),
        itens_comanda(*)
      `)
      .eq('id', req.params.id)
      .single()

    if (error) throw error
    if (!data) return res.status(404).json({ erro: 'Comanda não encontrada' })
    return res.json(data)
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao buscar comanda' })
  }
})

// POST /comandas/:id/plano-pendente — guarda (ou limpa) o plano contratado no atendimento,
// direto NA COMANDA. Assim a assinatura é criada ao finalizar mesmo que a comanda seja
// reaberta em OUTRO dispositivo (o registro não fica só na memória/sessão do navegador).
// body: { plano: {...} } para guardar, ou { plano: null } para limpar.
router.post('/:id/plano-pendente', autenticar, async (req, res) => {
  try {
    const plano = (req.body && req.body.plano) ? req.body.plano : null
    const { error } = await supabaseAdmin
      .from('comandas').update({ plano_pendente: plano }).eq('id', req.params.id)
    if (error) throw error
    return res.json({ ok: true })
  } catch (err) {
    console.error('[comandas/plano-pendente]', err.message)
    return res.status(500).json({ erro: 'Erro ao salvar plano pendente' })
  }
})

// POST /comandas/:id/corrigir-forma — troca a forma de pagamento de uma comanda
// JÁ finalizada, direto pelo id (serve pra qualquer comanda, inclusive avulsa).
// Gestor logado autoriza sozinho; caixa precisa da senha de autorização.
router.post('/:id/corrigir-forma', autenticar, exigirPerfil('proprietario','gerente','caixa'), async (req, res) => {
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
      .eq('id', req.params.id)
      .eq('status', 'finalizada')
      .select('id, total, forma_pgto')
    if (error) throw error
    if (!data || !data.length) return res.status(404).json({ erro: 'Comanda finalizada não encontrada.' })
    return res.json({ ok: true, forma: forma, comanda: data[0], autorizado_por: autorizador.nome })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao corrigir forma de pagamento' })
  }
})

// POST /comandas/:id/estornar — estorna/exclui uma comanda lançada errada.
// Tira do caixa e do faturamento. Gestor autoriza sozinho; caixa precisa de senha.
router.post('/:id/estornar', autenticar, exigirPerfil('proprietario','gerente','caixa'), exigirFuncao('estornar_comanda'), async (req, res) => {
  try {
    let autorizador = null
    if (['gerente', 'proprietario'].includes(req.usuario.perfil)) {
      autorizador = { id: req.usuario.id, nome: req.usuario.nome }
    } else {
      autorizador = await validarSenhaAutorizacao(req.body.senha)
      if (!autorizador) return res.status(403).json({ erro: 'Senha de autorização inválida.' })
    }

    const { data: cmd, error: e1 } = await supabaseAdmin
      .from('comandas').select('id, agendamento_id, cliente_id, pontos_resgatados').eq('id', req.params.id).single()
    if (e1 || !cmd) return res.status(404).json({ erro: 'Comanda não encontrada.' })

    // Devolve os pontos que foram resgatados nesta comanda (se houver) antes de excluir.
    if (cmd.cliente_id && (cmd.pontos_resgatados || 0) > 0) {
      const { data: cart } = await supabaseAdmin.from('carteira_pontos')
        .select('id,saldo').eq('cliente_id', cmd.cliente_id).single()
      if (cart) {
        await supabaseAdmin.from('carteira_pontos')
          .update({ saldo: (cart.saldo || 0) + cmd.pontos_resgatados }).eq('id', cart.id)
      }
    }

    // Devolve ao estoque o que esta comanda tinha baixado (venda desfeita).
    await sincronizarBaixaComanda(req.params.id, { zerar: true })
    await creditarPontosComanda(req.params.id, { zerar: true })   // tira os pontos que a comanda deu
    // Desfaz o plano que esta comanda renovou/ativou (volta a data e tira as fichas).
    await desfazerPlanoDaComanda(req.params.id)

    const { error: e2 } = await supabaseAdmin.from('comandas').delete().eq('id', req.params.id)
    if (e2) throw e2

    // Se a comanda estava ligada a um atendimento e NÃO sobrou outra comanda
    // para ele, devolve o atendimento para "agendado" (sai do faturamento e
    // pode ser refinalizado). Se for duplicata (outra comanda existe), só remove.
    if (cmd.agendamento_id) {
      const { data: outras } = await supabaseAdmin
        .from('comandas').select('id').eq('agendamento_id', cmd.agendamento_id).limit(1)
      if (!outras || !outras.length) {
        await supabaseAdmin.from('agendamentos').update({ status: 'agendado' }).eq('id', cmd.agendamento_id)
      }
    }
    return res.json({ ok: true, estornado_por: autorizador.nome })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao estornar comanda' })
  }
})

// POST /comandas — abrir nova comanda
router.post('/', autenticar, exigirPerfil('proprietario','gerente','colaborador','caixa'), async (req, res) => {
  try {
    const { agendamento_id, cliente_id, colaborador_id, unidade_id, observacao } = req.body

    if (!(await caixaAbertoNaUnidade(unidade_id || req.usuario.unidade_id))) return res.status(409).json(ERRO_CAIXA_FECHADO)

    const { data, error } = await supabaseAdmin
      .from('comandas')
      .insert({
        agendamento_id: agendamento_id || null,
        cliente_id:     cliente_id || null,
        colaborador_id: colaborador_id || req.usuario.id,
        unidade_id:     unidade_id || req.usuario.unidade_id,
        observacao:     observacao || null,
        criado_por:     req.usuario.id
      })
      .select()
      .single()

    if (error) throw error
    return res.status(201).json(data)
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao abrir comanda' })
  }
})

// POST /comandas/avulsa — cria e finaliza uma comanda numa única ação (venda no balcão, sem agendamento)
router.post('/avulsa', autenticar, exigirPerfil('proprietario','gerente','colaborador','caixa'), async (req, res) => {
  try {
    const { cliente_id, forma_pagamento, desconto = 0, itens, colaborador_id } = req.body
    if (!forma_pagamento) return res.status(400).json({ erro: 'forma_pagamento é obrigatório' })
    if (!Array.isArray(itens) || itens.length === 0) return res.status(400).json({ erro: 'Adicione pelo menos um item' })
    // Camada 2: quem não pode dar desconto não pode enviar desconto > 0
    if ((parseFloat(desconto) || 0) > 0 && !(await podeFuncao(req.usuario.perfil, 'desconto', req.usuario.perfil_base))) {
      return res.status(403).json({ erro: 'Seu perfil não pode dar desconto.' })
    }

    // #1 — cada produto comissionado (barbearia) precisa do barbeiro NO ITEM.
    const _ehProd = i => String((i && i.tipo) || '').toLowerCase().indexOf('produto') !== -1
    const prodIds = itens.filter(i => _ehProd(i) && i.id).map(i => i.id)
    if (prodIds.length) {
      const { data: prods } = await supabaseAdmin
        .from('produtos').select('id, categorias_produto(paga_comissao)').in('id', prodIds)
      const comissSet = new Set((prods || []).filter(p => p.categorias_produto && p.categorias_produto.paga_comissao).map(p => p.id))
      const faltando = itens.some(i => _ehProd(i) && comissSet.has(i.id) && !i.colaborador_id)
      if (faltando) return res.status(400).json({ erro: 'Informe o barbeiro de cada produto de barbearia.' })
    }

    // Resolve a unidade da avulsa: body (tela) → token → cadastro do colaborador.
    // O proprietário não tem unidade fixa; se nada resolver, BARRA (não grava órfã).
    let unidadeAvulsa = req.body.unidade_id || req.usuario.unidade_id || null
    if (!unidadeAvulsa && req.usuario.id && req.usuario.perfil !== 'proprietario' && req.usuario.perfil !== 'cliente') {
      const { data: colU } = await supabaseAdmin.from('colaboradores').select('unidade_id').eq('id', req.usuario.id).single()
      if (colU && colU.unidade_id) unidadeAvulsa = colU.unidade_id
    }
    if (!unidadeAvulsa) {
      return res.status(400).json({ erro: 'Não foi possível definir a unidade desta comanda. Selecione a unidade ou peça para o gerente lançar.' })
    }

    if (!(await caixaAbertoNaUnidade(unidadeAvulsa))) return res.status(409).json(ERRO_CAIXA_FECHADO)

    const { data: comanda, error: errC } = await supabaseAdmin
      .from('comandas')
      .insert({ agendamento_id: null, cliente_id: cliente_id || null, colaborador_id: colaborador_id || req.usuario.id, unidade_id: unidadeAvulsa, aberta_em: new Date().toISOString(), observacao: 'Comanda avulsa', criado_por: req.usuario.id })
      .select().single()
    if (errC) throw errC

    let subtotal = 0
    const produtosVendidos = []
    for (const it of itens) {
      // aceita 'produto'/'Produto' (tela antiga manda maiúsculo e o produto virava serviço sem baixa)
      const _tl  = String(it.tipo || '').toLowerCase()
      const tipo = _tl.indexOf('produto') !== -1 ? 'produto' : (_tl.indexOf('plano') !== -1 ? 'plano' : 'servico')
      const qtd  = parseInt(it.quantidade) || 1
      // valor editado no widget (cobrar mais/menos/zerar); se não veio, usa o de tabela
      const valorCustom = (it.valor !== undefined && it.valor !== null && !isNaN(parseFloat(it.valor))) ? parseFloat(it.valor) : null
      let descricao, valor_unit, servico_id = null, produto_id = null, fichaBar = false
      if (tipo === 'servico' || tipo === 'plano') {
        const { data: s } = await supabaseAdmin.from('servicos').select('nome, valor').eq('id', it.id).single()
        if (!s) { await supabaseAdmin.from('comandas').delete().eq('id', comanda.id); return res.status(404).json({ erro: 'Serviço não encontrado' }) }
        descricao = s.nome; valor_unit = valorCustom != null ? valorCustom : s.valor; servico_id = it.id
      } else {
        const { data: p } = await supabaseAdmin.from('produtos').select('nome, valor_venda, categorias_produto(paga_comissao)').eq('id', it.id).single()
        if (!p) { await supabaseAdmin.from('comandas').delete().eq('id', comanda.id); return res.status(404).json({ erro: 'Produto não encontrado' }) }
        descricao = p.nome; produto_id = it.id
        const ehBar = !!(p.categorias_produto && p.categorias_produto.paga_comissao === false)
        if (it.ficha && ehBar) { valor_unit = Math.max(0, parseFloat(p.valor_venda || 0) - 8); fichaBar = true }
        else { valor_unit = valorCustom != null ? valorCustom : p.valor_venda }
        produtosVendidos.push({ produto_id, quantidade: qtd })
      }
      subtotal += parseFloat(valor_unit) * qtd
      await supabaseAdmin.from('itens_comanda').insert({ comanda_id: comanda.id, tipo, servico_id, produto_id, descricao, quantidade: qtd, valor_unit, colaborador_id: (it.colaborador_id || null), ficha_bar: fichaBar })
    }

    const total = Math.max(0, subtotal - parseFloat(desconto || 0))
    const pagsAvulsa = montarPagamentos(req.body.pagamentos, total)
    const { data: fin, error: errF } = await supabaseAdmin
      .from('comandas')
      .update({ status: 'finalizada', forma_pgto: formaPrincipalDe(pagsAvulsa, forma_pagamento), pagamentos: pagsAvulsa, desconto, subtotal, total, finalizada_em: new Date().toISOString() })
      .eq('id', comanda.id).select().single()
    if (errF) throw errF

    // baixa de estoque pelos itens gravados (fonte única, idempotente)
    if (produtosVendidos.length) {
      await sincronizarBaixaComanda(comanda.id, { unidade_id: fin.unidade_id, responsavel_id: fin.colaborador_id })
      await creditarPontosComanda(comanda.id)
    }
    return res.status(201).json(fin)
  } catch (err) {
    console.error('[comandas/avulsa]', err.message)
    return res.status(500).json({ erro: 'Erro ao registrar comanda avulsa' })
  }
})

// POST /comandas/:id/itens — adicionar serviço ou produto
router.post('/:id/itens', autenticar, async (req, res) => {
  try {
    const { tipo, servico_id, produto_id, quantidade = 1, colaborador_id, ficha } = req.body
    const comanda_id = req.params.id
    if (!(await caixaAbertoNaUnidade(await unidadeDaComanda(comanda_id)))) return res.status(409).json(ERRO_CAIXA_FECHADO)

    let descricao, valor_unit, ficha_bar = false

    if (tipo === 'servico' && servico_id) {
      const { data: s } = await supabaseAdmin.from('servicos').select('*').eq('id', servico_id).single()
      if (!s) return res.status(404).json({ erro: 'Serviço não encontrado' })
      descricao  = s.nome
      // cliente conveniado paga o valor convênio do serviço
      const { data: cmdCli } = await supabaseAdmin.from('comandas').select('cliente_id').eq('id', comanda_id).single()
      valor_unit = await precoServicoCliente(s, cmdCli && cmdCli.cliente_id)
    } else if (tipo === 'produto' && produto_id) {
      const { data: p } = await supabaseAdmin.from('produtos')
        .select('nome, valor_venda, categorias_produto(paga_comissao)').eq('id', produto_id).single()
      if (!p) return res.status(404).json({ erro: 'Produto não encontrado' })
      descricao  = p.nome
      valor_unit = p.valor_venda
      // Ficha de bar: só vale para produto de BAR (categoria que NÃO paga comissão).
      // Cada ficha cobre até R$8 (≤8 zera; >8 desconta 8 e paga a diferença).
      const ehBar = !!(p.categorias_produto && p.categorias_produto.paga_comissao === false)
      if (ficha && ehBar) {
        valor_unit = Math.max(0, parseFloat(p.valor_venda || 0) - 8)
        ficha_bar = true
      }
    } else if (tipo === 'plano') {
      // Mensalidade de plano lançada no atendimento (valor e descrição vêm do body).
      descricao  = req.body.descricao || 'Mensalidade de plano'
      valor_unit = parseFloat(req.body.valor_unit) || 0
    } else {
      return res.status(400).json({ erro: 'tipo inválido ou id ausente' })
    }

    const { data, error } = await supabaseAdmin
      .from('itens_comanda')
      .insert({ comanda_id, tipo, servico_id: servico_id || null, produto_id: produto_id || null, descricao, quantidade, valor_unit, colaborador_id: colaborador_id || null, ficha_bar })
      .select()
      .single()

    if (error) throw error
    return res.status(201).json(data)
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao adicionar item' })
  }
})

// POST /comandas/:id/convenio — marca/desmarca o cliente da comanda como conveniado.
// body: { empresa: 'Nome da empresa' }  ou  { empresa: null } para tirar o convênio.
// Salva no CADASTRO do cliente (vale nas próximas vezes e no app) e reprecifica
// os serviços desta comanda (convênio <-> preço normal). Itens de plano não mudam.
router.post('/:id/convenio', autenticar, async (req, res) => {
  try {
    const { data: cmd } = await supabaseAdmin.from('comandas').select('id, cliente_id, status').eq('id', req.params.id).single()
    if (!cmd) return res.status(404).json({ erro: 'Comanda não encontrada' })
    if (!cmd.cliente_id) return res.status(400).json({ erro: 'Vincule o cliente à comanda antes de marcar convênio.' })
    const empresa = (req.body && typeof req.body.empresa === 'string' && req.body.empresa.trim()) ? req.body.empresa.trim().slice(0, 80) : null
    // manter=true: só confere os preços (tela abrindo a comanda de quem já é conveniado)
    const manter = !!(req.body && req.body.manter)
    if (!manter) {
      const { error: eC } = await supabaseAdmin.from('clientes').update({
        convenio_empresa: empresa, convenio_desde: empresa ? new Date().toISOString() : null
      }).eq('id', cmd.cliente_id)
      if (eC) throw eC
    }
    const itensAtualizados = []
    if (cmd.status === 'aberta') {
      const { data: its } = await supabaseAdmin.from('itens_comanda')
        .select('id, tipo, servico_id, valor_unit').eq('comanda_id', cmd.id).eq('tipo', 'servico').not('servico_id', 'is', null)
      const ids = [...new Set((its || []).map(i => i.servico_id))]
      const { data: servs } = ids.length ? await supabaseAdmin.from('servicos').select('*').in('id', ids) : { data: [] }
      const mapa = {}; (servs || []).forEach(sv => { mapa[sv.id] = sv })
      for (const it of (its || [])) {
        const sv = mapa[it.servico_id]; if (!sv) continue
        const novo = empresa ? precoConvenio(sv) : (parseFloat(sv.valor) || 0)
        if (Math.abs(novo - (parseFloat(it.valor_unit) || 0)) < 0.005) continue
        // conferência automática: só troca quem está no preço normal (não desfaz valor digitado à mão)
        if (manter && Math.abs((parseFloat(it.valor_unit) || 0) - (parseFloat(sv.valor) || 0)) >= 0.005) continue
        await supabaseAdmin.from('itens_comanda').update({ valor_unit: novo }).eq('id', it.id)
        itensAtualizados.push({ id: it.id, valor_unit: novo })
      }
    }
    return res.json({ ok: true, empresa, itens: itensAtualizados })
  } catch (err) {
    console.error('[comandas/convenio]', err.message)
    return res.status(500).json({ erro: 'Erro ao salvar convênio: ' + err.message })
  }
})

// DELETE /comandas/:id/itens/:item_id
router.delete('/:id/itens/:item_id', autenticar, async (req, res) => {
  try {
    const { error } = await supabaseAdmin
      .from('itens_comanda').delete()
      .eq('id', req.params.item_id).eq('comanda_id', req.params.id)
    if (error) throw error
    return res.json({ mensagem: 'Item removido' })
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao remover item' })
  }
})

// PATCH /comandas/:id/itens/:item_id — editar valor e/ou nome do item
// (permite cobrar mais, menos ou zerar; o total da comanda recalcula sozinho)
router.patch('/:id/itens/:item_id', autenticar, async (req, res) => {
  try {
    if (!(await caixaAbertoNaUnidade(await unidadeDaComanda(req.params.id)))) return res.status(409).json(ERRO_CAIXA_FECHADO)
    const patch = {}
    if (req.body.valor_unit !== undefined && req.body.valor_unit !== null) {
      const v = parseFloat(req.body.valor_unit)
      if (isNaN(v) || v < 0) return res.status(400).json({ erro: 'Valor inválido' })
      patch.valor_unit = v
    }
    if (req.body.quantidade !== undefined && req.body.quantidade !== null) {
      const q = parseInt(req.body.quantidade)
      if (isNaN(q) || q < 1) return res.status(400).json({ erro: 'Quantidade inválida' })
      patch.quantidade = q
    }
    if (typeof req.body.descricao === 'string' && req.body.descricao.trim()) {
      patch.descricao = req.body.descricao.trim()
    }
    if (req.body.tipo === 'plano' || req.body.tipo === 'servico') {
      patch.tipo = req.body.tipo
    }
    if (!Object.keys(patch).length) {
      return res.status(400).json({ erro: 'Nada para atualizar' })
    }
    const { data, error } = await supabaseAdmin
      .from('itens_comanda').update(patch)
      .eq('id', req.params.item_id).eq('comanda_id', req.params.id)
      .select()
      .single()
    if (error) throw error
    return res.json(data)
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao atualizar item' })
  }
})

// Ativa (nova) ou RENOVA a assinatura + gera fichas. Núcleo idêntico ao do
// /assinaturas/cobrar, usado na FINALIZAÇÃO quando a comanda cobra mensalidade
// de plano. NÃO cria comanda — o pagamento já é o item de plano da comanda.
// Lança erro em caso de problema (o finalizar decide como reagir).
async function ativarOuRenovarPlano({ cliente_id, plano_id, vendedor_id, forma_pgto, assinatura_id = null, data_renovacao = null }) {
  if (!cliente_id || !plano_id || !vendedor_id) throw new Error('Dados do plano incompletos.')
  const dataVencManual = (data_renovacao && /^\d{4}-\d{2}-\d{2}$/.test(String(data_renovacao)))
    ? String(data_renovacao).slice(0, 10) : null
  const { data: plano } = await supabaseAdmin.from('planos').select('id, nome, valor_mensal, fichas_bar_mes').eq('id', plano_id).single()
  if (!plano) throw new Error('Plano não encontrado.')
  const hoje = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10)
  // Vencimento SEMPRE no mesmo DIA do mês da contratação (mesma regra do /assinaturas/cobrar).
  function _ymdComDia(ano, mes0, dia) {
    const ultimo = new Date(Date.UTC(ano, mes0 + 1, 0)).getUTCDate()
    const d = Math.min(dia, ultimo)
    return ano + '-' + String(mes0 + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0')
  }
  function proximaRenovacao(atualRenovYMD, dataInicioYMD) {
    const ancoraSrc = String(dataInicioYMD || atualRenovYMD || hoje).slice(0, 10)
    const dia = parseInt(ancoraSrc.slice(8, 10), 10) || 1
    const refBase = String(atualRenovYMD || hoje).slice(0, 10)
    let ano = parseInt(refBase.slice(0, 4), 10)
    let mes0 = parseInt(refBase.slice(5, 7), 10) - 1 + 1
    let cand = _ymdComDia(ano + Math.floor(mes0 / 12), ((mes0 % 12) + 12) % 12, dia)
    let guard = 0
    while (cand <= hoje && guard < 36) {
      mes0 += 1; cand = _ymdComDia(ano + Math.floor(mes0 / 12), ((mes0 % 12) + 12) % 12, dia); guard++
    }
    return cand
  }
  // IDEMPOTÊNCIA — 1 renovação por ciclo. Se esta assinatura já gerou um lote de
  // fichas nos últimos 20 dias, a renovação é tratada como "já feita no ciclo":
  // NÃO avança o vencimento e NÃO gera novo lote (mata o "volta a ter 4 toda visita"
  // e o vencimento correndo pra frente). Só garante que fica ativa.
  let jaRenovouNoCiclo = false
  if (assinatura_id) {
    const limite20 = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString()   // só trava clique repetido (3 dias); cada mensalidade paga avança 1 ciclo
    const { data: loteRecente } = await supabaseAdmin.from('fichas_plano')
      .select('id').eq('assinatura_id', assinatura_id).gte('gerada_em', limite20).limit(1)
    jaRenovouNoCiclo = !!(loteRecente && loteRecente.length)
  }
  let assinatura, criouNova = false, antes = null, lote_id = null
  if (assinatura_id) {
    const { data: atual } = await supabaseAdmin.from('assinaturas').select('*').eq('id', assinatura_id).single()
    if (!atual) throw new Error('Assinatura não encontrada.')
    antes = { status: atual.status, data_renovacao: atual.data_renovacao, plano_id: atual.plano_id,
              vendedor_id: atual.vendedor_id, forma_pgto: atual.forma_pgto }
    const baseRenov = atual.data_renovacao ? String(atual.data_renovacao).slice(0, 10) : hoje
    // Plano CANCELADO (cliente sumiu +45 dias) voltando: é um contrato novo — o dia do plano
    // passa a ser o dia de hoje e vence daqui a 1 mês. Antes mantinha o dia antigo e podia
    // vencer em poucos dias (pagava hoje e na semana seguinte já aparecia vencido).
    const limite45 = new Date(Date.now() - 3 * 3600 * 1000 - 45 * 24 * 3600 * 1000).toISOString().slice(0, 10)
    const reativando = String(atual.status) === 'cancelada' || baseRenov < limite45
    // já renovado no ciclo: mantém a data atual; senão avança pro próximo dia-fixo.
    // pagou com o vencimento já no passado: SEMPRE avança (senão o plano seguia 'vencido' mesmo pago)
    const novaData = dataVencManual || (reativando ? proximaRenovacao(hoje, hoje)
      : ((jaRenovouNoCiclo && baseRenov >= hoje) ? baseRenov : proximaRenovacao(baseRenov, atual.data_inicio)))
    const { data: upd, error: eU } = await supabaseAdmin.from('assinaturas').update({
      ...(reativando ? { data_inicio: hoje } : {}),
      plano_id, status: 'ativa', data_renovacao: novaData,
      vendedor_id, vendedor_id_2: atual.vendedor_id_2, valor_split_1: atual.valor_split_1,
      forma_pgto: forma_pgto || atual.forma_pgto, atualizado_em: new Date().toISOString()
    }).eq('id', assinatura_id).select().single()
    if (eU) throw eU
    assinatura = upd
  } else {
    const { data: jaTem } = await supabaseAdmin.from('assinaturas')
      .select('id').eq('cliente_id', cliente_id).eq('status', 'ativa').limit(1)
    if (jaTem && jaTem.length) { const e = new Error('Cliente já tem assinatura ativa.'); e.code = 'JA_ATIVA'; throw e }
    const { data: nova, error: eN } = await supabaseAdmin.from('assinaturas').insert({
      cliente_id, plano_id, status: 'ativa',
      data_inicio: hoje, data_renovacao: dataVencManual || proximaRenovacao(hoje, hoje),
      vendedor_id, forma_pgto
    }).select().single()
    if (eN) throw eN
    assinatura = nova; criouNova = true
  }
  // fichas de bar do ciclo (acumulam, validade 90 dias) — só se NÃO renovou no ciclo.
  if (!jaRenovouNoCiclo) {
    try {
      const qtdFichas = parseInt(plano.fichas_bar_mes) || 0
      if (qtdFichas > 0) {
        const agora = new Date(); const expira = new Date(agora.getTime() + 90 * 24 * 3600 * 1000)
        const { data: lote } = await supabaseAdmin.from('fichas_plano').insert({
          cliente_id, assinatura_id: assinatura.id, plano_id, quantidade: qtdFichas, usadas: 0,
          gerada_em: agora.toISOString(), expira_em: expira.toISOString(),
          origem: assinatura_id ? 'renovacao' : 'nova_assinatura'
        }).select('id').single()
        lote_id = (lote && lote.id) || null
      }
    } catch (e) { console.error('[fichas-plano] gerar (finalizar):', e.message) }
  }
  return { assinatura, criouNova, jaRenovouNoCiclo, antes, lote_id }
}

// DESFAZ o plano que uma comanda renovou/ativou (usado ao REABRIR ou ESTORNAR).
// Antes, reabrir/estornar só mexia na comanda: a assinatura seguia renovada
// (ou criada), as fichas do ciclo ficavam e, ao refazer, o plano não era cobrado.
//   restaurarPendente=true (reabrir): devolve o plano para a comanda, e ao
//   finalizar de novo ele é renovado outra vez (com o barbeiro certo).
async function desfazerPlanoDaComanda(comanda_id, { restaurarPendente = false } = {}) {
  try {
    const { data: c, error } = await supabaseAdmin.from('comandas')
      .select('id, colaborador_id, plano_aplicado').eq('id', comanda_id).single()
    if (error || !c || !c.plano_aplicado) return { desfeito: false }
    const pa = c.plano_aplicado
    if (pa.lote_id) {
      // tira as fichas do ciclo (só as que ainda não foram usadas)
      const { data: lote } = await supabaseAdmin.from('fichas_plano').select('id, usadas').eq('id', pa.lote_id).single()
      if (lote) {
        if (!(parseInt(lote.usadas) > 0)) await supabaseAdmin.from('fichas_plano').delete().eq('id', lote.id)
        else await supabaseAdmin.from('fichas_plano').update({ quantidade: parseInt(lote.usadas) }).eq('id', lote.id)
      }
    }
    if (pa.assinatura_id) {
      if (pa.criou_nova) {
        await supabaseAdmin.from('assinaturas').update({ status: 'cancelada', atualizado_em: new Date().toISOString() }).eq('id', pa.assinatura_id)
      } else if (pa.antes) {
        await supabaseAdmin.from('assinaturas').update({ ...pa.antes, atualizado_em: new Date().toISOString() }).eq('id', pa.assinatura_id)
      }
    }
    const upd = { plano_aplicado: null }
    if (restaurarPendente && pa.pp && pa.pp.plano_id) {
      upd.plano_pendente = { ...pa.pp, assinatura_id: pa.criou_nova ? null : (pa.pp.assinatura_id || pa.assinatura_id || null) }
    }
    await supabaseAdmin.from('comandas').update(upd).eq('id', comanda_id)
    return { desfeito: true }
  } catch (e) {
    console.error('[desfazer plano]', comanda_id, e.message)
    return { desfeito: false, erro: e.message }
  }
}

// Comanda de agendamento: o barbeiro da comanda segue o da AGENDA.
// (Arrastar o atendimento para outro barbeiro não mudava a comanda já aberta e a
//  comissão ia para o barbeiro antigo.) Troca também os itens e o vendedor do plano
//  que estavam no barbeiro antigo.
async function alinharBarbeiroComAgenda(comanda_id) {
  try {
    const { data: c } = await supabaseAdmin.from('comandas')
      .select('id, agendamento_id, colaborador_id, plano_pendente').eq('id', comanda_id).single()
    if (!c || !c.agendamento_id) return
    const { data: ag } = await supabaseAdmin.from('agendamentos').select('colaborador_id').eq('id', c.agendamento_id).single()
    if (!ag || !ag.colaborador_id || ag.colaborador_id === c.colaborador_id) return
    await trocarBarbeiroDaComanda(c, c.colaborador_id, ag.colaborador_id)
  } catch (e) { console.error('[alinhar barbeiro]', comanda_id, e.message) }
}
async function trocarBarbeiroDaComanda(c, antigo, novo) {
  const upd = { colaborador_id: novo }
  if (c.plano_pendente && c.plano_pendente.vendedor_id && c.plano_pendente.vendedor_id === antigo) {
    upd.plano_pendente = { ...c.plano_pendente, vendedor_id: novo }
  }
  await supabaseAdmin.from('comandas').update(upd).eq('id', c.id)
  if (antigo) await supabaseAdmin.from('itens_comanda').update({ colaborador_id: novo }).eq('comanda_id', c.id).eq('colaborador_id', antigo)
}

// RENOVA/ATIVA o plano marcado na comanda (plano_pendente) — usado por TODAS as
// rotas que finalizam comanda. Antes só o PUT /comandas/:id/finalizar fazia isso;
// pelo finalizar do AGENDAMENTO o plano era cobrado mas NÃO renovava (caso Márcio).
async function aplicarPlanoPendente(comanda_id, forma) {
  let plano_renovado = false
    try {
      const { data: cmd } = await supabaseAdmin.from('comandas')
        .select('cliente_id, colaborador_id, plano_pendente, plano_aplicado, observacao').eq('id', comanda_id).single()
      let pp = cmd && cmd.plano_pendente
      const { data: itPlano } = await supabaseAdmin.from('itens_comanda')
        .select('valor_unit, colaborador_id').eq('comanda_id', comanda_id).eq('tipo', 'plano')
      const temItemPlano = (itPlano || []).some(i => (parseFloat(i.valor_unit) || 0) > 0)
      // Mensalidade cobrada (item de plano >= R$80) mas a tela não marcou o plano na comanda:
      // renova a assinatura que o cliente já tem (antes a mensalidade era cobrada e o plano ficava vencido).
      if (!pp && cmd && cmd.cliente_id && !cmd.plano_aplicado && cmd.observacao !== 'Mensalidade de plano' && (itPlano || []).some(i => (parseFloat(i.valor_unit) || 0) >= 80)) {
        const { data: ass } = await supabaseAdmin.from('assinaturas').select('id, plano_id, vendedor_id')
          .eq('cliente_id', cmd.cliente_id).order('data_renovacao', { ascending: false }).limit(1)
        if (ass && ass[0] && ass[0].plano_id) pp = { plano_id: ass[0].plano_id, assinatura_id: ass[0].id, vendedor_id: ass[0].vendedor_id, renovar: true, inferido: true }
      }
      // barbeiro da mensalidade: o marcado, senão o do item de plano, senão o da comanda
      const vendedorPlano = (pp && pp.vendedor_id) || ((itPlano || []).find(i => i.colaborador_id) || {}).colaborador_id || (cmd && cmd.colaborador_id) || null
      if (temItemPlano && pp && pp.plano_id && cmd.cliente_id) {
        const r = await ativarOuRenovarPlano({
          cliente_id: cmd.cliente_id,
          plano_id: pp.plano_id,
          vendedor_id: vendedorPlano,
          forma_pgto: forma,
          assinatura_id: pp.assinatura_id || null
        })
        plano_renovado = true
        // guarda o que foi feito, para poder DESFAZER se a comanda for reaberta/estornada
        const { error: ePa } = await supabaseAdmin.from('comandas').update({ plano_aplicado: {
          assinatura_id: r.assinatura && r.assinatura.id, criou_nova: !!r.criouNova,
          antes: r.antes, lote_id: r.lote_id, pp
        } }).eq('id', comanda_id)
        if (ePa) console.error('[finalizar] plano_aplicado (rodou o SQL da coluna?):', ePa.message)
      }
      // limpa o plano_pendente sempre (consumido ou descartado por não ter item de plano)
      if (pp) {
        await supabaseAdmin.from('comandas').update({ plano_pendente: null }).eq('id', comanda_id)
      }
    } catch (ePlano) {
      console.error('[finalizar] renovar plano:', ePlano.message)
      // não derruba a finalização: a comanda já está fechada. plano_renovado fica false
      // e o widget cai no fallback (/assinaturas/cobrar).
    }

  return plano_renovado
}

// PUT /comandas/:id/finalizar
router.put('/:id/finalizar', autenticar, async (req, res) => {
  try {
    const { forma_pgto, desconto = 0 } = req.body
    const { id } = req.params

    if (!(await caixaAbertoNaUnidade(await unidadeDaComanda(id)))) return res.status(409).json(ERRO_CAIXA_FECHADO)

    if (!forma_pgto) return res.status(400).json({ erro: 'forma_pgto é obrigatório' })
    await alinharBarbeiroComAgenda(id)
    // Camada 2: quem não pode dar desconto não pode enviar desconto > 0
    if ((parseFloat(desconto) || 0) > 0 && !(await podeFuncao(req.usuario.perfil, 'desconto', req.usuario.perfil_base))) {
      return res.status(403).json({ erro: 'Seu perfil não pode dar desconto.' })
    }

    // Recalcula total com desconto
    const { data: itens } = await supabaseAdmin
      .from('itens_comanda').select('valor_unit, quantidade').eq('comanda_id', id)

    const subtotal = (itens || []).reduce((s, i) => s + (parseFloat(i.valor_unit)||0) * (parseInt(i.quantidade)||1), 0)
    const total    = Math.max(0, subtotal - parseFloat(desconto))
    const pagsFin  = montarPagamentos(req.body.pagamentos, total)

    const { data, error } = await supabaseAdmin
      .from('comandas')
      .update({ status: 'finalizada', forma_pgto: formaPrincipalDe(pagsFin, forma_pgto), pagamentos: pagsFin, desconto, subtotal, total, finalizada_em: new Date().toISOString() })
      .eq('id', id).select().single()

    if (error) throw error

    // Baixa de estoque: só a DIFERENÇA (idempotente — re-finalizar após reabrir não baixa 2x;
    // item removido na correção volta ao estoque; produto zerado também baixa).
    await sincronizarBaixaComanda(id, { unidade_id: data.unidade_id, responsavel_id: data.colaborador_id })
    await creditarPontosComanda(id)   // pontos do cliente (serviço + mensalidade)

    // CONSUMO DE FICHAS: feito pelo GATILHO trg_consumir_fichas (na tabela comandas,
    // quando status vira 'finalizada'). A chamada manual que existia aqui foi REMOVIDA
    // porque, somada ao gatilho, debitava a ficha 2× nesta rota. Fonte única = gatilho.

    // Se a comanda é de um agendamento, conclui o agendamento junto (status + valor real).
    if (data && data.agendamento_id) {
      await supabaseAdmin.from('agendamentos')
        .update({ status: 'concluido', valor: total })
        .eq('id', data.agendamento_id)
        .then(() => {}).catch(() => {})
    }

    // RENOVAÇÃO/ATIVAÇÃO DE PLANO NA FINALIZAÇÃO (atômico).
    // Trava de segurança: só renova se a comanda REALMENTE cobra mensalidade agora,
    // ou seja, se existe item tipo='plano' com valor > 0. Sem isso, o plano_pendente
    // é ignorado (ex.: cliente veio só fazer a barba) e é limpo pra não ficar sujeira.
    const plano_renovado = await aplicarPlanoPendente(id, data.forma_pgto)

    return res.json({ ...data, plano_renovado })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ erro: 'Erro ao finalizar comanda' })
  }
})

module.exports = router
module.exports.desfazerPlanoDaComanda = desfazerPlanoDaComanda
module.exports.aplicarPlanoPendente = aplicarPlanoPendente
module.exports.trocarBarbeiroDaComanda = trocarBarbeiroDaComanda
