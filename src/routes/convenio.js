// ============================================================
// CONVÊNIO DE EMPRESAS
// Cliente conveniado (clientes.convenio_empresa preenchido) paga o
// "valor convênio" do serviço: servicos.valor_convenio, ou, se o serviço
// não tiver esse valor cadastrado, o preço com 15% de desconto ARREDONDADO
// para reais inteiros (ex.: 45 -> 38, 55 -> 47, 90 -> 77).
// ============================================================
const { supabaseAdmin } = require('../config/supabase')

function precoConvenio(servico) {
  if (!servico) return 0
  const vc = servico.valor_convenio
  if (vc != null && vc !== '' && !isNaN(parseFloat(vc))) return parseFloat(vc)
  return Math.round((parseFloat(servico.valor) || 0) * 0.85)
}

async function empresaConvenio(cliente_id) {
  if (!cliente_id) return null
  try {
    const { data } = await supabaseAdmin.from('clientes').select('convenio_empresa').eq('id', cliente_id).maybeSingle()
    const e = data && data.convenio_empresa
    return e && String(e).trim() ? String(e).trim() : null
  } catch (e) { return null }   // coluna ainda não criada: ninguém é conveniado
}

// preço do serviço para este cliente (normal ou convênio)
async function precoServicoCliente(servico, cliente_id) {
  if (!servico) return 0
  const emp = await empresaConvenio(cliente_id)
  return emp ? precoConvenio(servico) : (parseFloat(servico.valor) || 0)
}

module.exports = { precoConvenio, empresaConvenio, precoServicoCliente }
