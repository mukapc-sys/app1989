// ============================================================
// PONTOS DE FIDELIDADE — crédito feito pelo SERVIDOR ao finalizar a comanda.
// Antes o crédito era pedido pela tela depois de fechar a comanda: se a tela
// fechasse antes, caísse a internet ou o cliente fosse assinante (serviço zerado
// e mensalidade fora da conta), o cliente ficava sem ponto.
// Regra: 1 ponto por R$1 pago em SERVIÇO + MENSALIDADE de plano.
// Idempotente: guarda em comandas.pontos_creditados o que já creditou e só
// lança a diferença (re-finalizar após reabrir não credita 2x; estorno devolve).
// ============================================================
const { supabaseAdmin } = require('../config/supabase')

async function creditarPontosComanda(comanda_id, opts = {}) {
  if (!comanda_id) return 0
  try {
    const { data: cmd, error: e0 } = await supabaseAdmin.from('comandas')
      .select('id, cliente_id, status, pontos_creditados').eq('id', comanda_id).single()
    if (e0 || !cmd || !cmd.cliente_id) return 0
    let devido = 0
    if (!opts.zerar && String(cmd.status) === 'finalizada') {
      const { data: its } = await supabaseAdmin.from('itens_comanda')
        .select('tipo, valor_unit, quantidade').eq('comanda_id', comanda_id)
      const soma = (its || []).reduce((s, it) => {
        const t = String(it.tipo || '').toLowerCase()
        if (t.indexOf('servic') === -1 && t.indexOf('plano') === -1) return s
        return s + (parseFloat(it.valor_unit) || 0) * (parseInt(it.quantidade) || 1)
      }, 0)
      devido = Math.max(0, Math.floor(soma))
    }
    const ja = parseInt(cmd.pontos_creditados) || 0
    const delta = devido - ja
    if (delta === 0) return 0
    const { data: cart } = await supabaseAdmin.from('carteira_pontos')
      .select('id, saldo, total_acumulado').eq('cliente_id', cmd.cliente_id).maybeSingle()
    if (cart) {
      const { error: eU } = await supabaseAdmin.from('carteira_pontos').update({
        saldo: Math.max(0, (parseInt(cart.saldo) || 0) + delta),
        total_acumulado: Math.max(0, (parseInt(cart.total_acumulado) || 0) + delta)
      }).eq('id', cart.id)
      if (eU) throw eU
    } else if (delta > 0) {
      const { error: eI } = await supabaseAdmin.from('carteira_pontos').insert({ cliente_id: cmd.cliente_id, saldo: delta, total_acumulado: delta })
      if (eI) throw eI
    }
    const { error: eM } = await supabaseAdmin.from('comandas').update({ pontos_creditados: devido }).eq('id', comanda_id)
    if (eM) console.error('[pontos] marcar comanda (rodou o SQL da coluna?):', eM.message)
    try {
      await supabaseAdmin.from('historico_pontos').insert({
        cliente_id: cmd.cliente_id, tipo: delta > 0 ? 'credito' : 'estorno', pontos: delta,
        descricao: delta > 0 ? 'Pontos da comanda' : 'Comanda corrigida/estornada'
      })
    } catch (eH) { /* histórico é opcional */ }
    return delta
  } catch (e) {
    console.error('[pontos] creditar', comanda_id, e.message)
    return 0
  }
}

module.exports = { creditarPontosComanda }
