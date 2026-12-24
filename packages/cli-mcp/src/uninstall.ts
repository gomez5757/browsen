import { parseArgs } from 'node:util';
import { uninstallNativeHost } from '@browsen/native-host';

export async function main(args: string[]) {
  const { values } = parseArgs({ args, options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } } });
  const plan = await uninstallNativeHost({ dryRun: values['dry-run'] === true });
  const state = values['dry-run'] ? 'dry-run' : plan.length ? 'uninstalled' : 'nothing-removed';
  const names = plan.map(item => item.browser).join(', ');
  console.log(values.json ? JSON.stringify({ ok: true, state, browsers: plan.map(item => item.browser) })
    : !plan.length ? 'No se ha quitado ningún registro: no hay ninguno que haya creado este instalador.'
    : (values['dry-run'] ? 'Se quitaría' : 'Quitado') + ` el registro de Browsen en ${names}. Tus datos siguen en su carpeta y la extensión se quita desde el navegador. Para quitar Browsen de Claude, Codex u otros agentes: browsen init AGENTE --undo.`);
}
