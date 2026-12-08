export interface CapturedRequest {
  method: string;
  url: string;
  headers?: unknown;
  body?: unknown;
  cookies?: unknown;
}

type Format = 'typescript' | 'python' | 'mcp';
type Auth = 'guardian' | 'oauth';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export function sessionToApiClient(
  capture: readonly CapturedRequest[],
  format: Format,
  auth: Auth = 'guardian',
): string {
  if (auth !== 'guardian' && auth !== 'oauth') throw new Error('Unsupported authentication mode');
  // Captured URLs, headers and payloads can carry credentials under arbitrary names.
  const sequence = capture.map(({ method }) => {
    const normalized = typeof method === 'string' ? method.toUpperCase() : '';
    if (!methods.has(normalized)) throw new Error('Unsupported HTTP method in capture');
    return normalized;
  });
  const transport = auth === 'guardian' ? 'guardianRequest' : 'oauthRequest';
  const integration = auth === 'guardian'
    ? 'Supply a transport backed by the local Browsen Guardian bridge.'
    : 'Supply an OAuth transport that obtains authorization at runtime.';

  switch (format) {
    case 'typescript':
      return `// ${integration}
type Step = { url: string; body?: unknown };
type Transport = (method: string, step: Step) => Promise<unknown>;
const methods = ${JSON.stringify(sequence)};

export async function run(steps: readonly Step[], ${transport}: Transport) {
  if (steps.length !== methods.length) throw new Error('Provide one input per request');
  const results: unknown[] = [];
  for (const [index, method] of methods.entries()) {
    const { url, body } = steps[index]!;
    results.push(await ${transport}(method, { url, body }));
  }
  return results;
}
`;
    case 'python':
      return `# ${integration}
METHODS = ${JSON.stringify(sequence)}

async def run(steps, ${auth === 'guardian' ? 'guardian_request' : 'oauth_request'}):
    if len(steps) != len(METHODS):
        raise ValueError('Provide one input per request')
    results = []
    for method, step in zip(METHODS, steps):
        results.append(await ${auth === 'guardian' ? 'guardian_request' : 'oauth_request'}(
            method, url=step['url'], body=step.get('body')
        ))
    return results
`;
    case 'mcp':
      return JSON.stringify({
        tool: {
          name: 'run_captured_sequence',
          description: `Runs ${sequence.length} requests in order. ${integration}`,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['steps'],
            properties: {
              steps: {
                type: 'array', minItems: sequence.length, maxItems: sequence.length,
                items: {
                  type: 'object', required: ['url'], additionalProperties: false,
                  properties: { url: { type: 'string' }, body: {} },
                },
              },
            },
          },
        },
        handlerTemplate: sessionToApiClient(sequence.map((method) => ({ method, url: '' })), 'typescript', auth),
      }, null, 2);
    default:
      throw new Error('Unsupported output format');
  }
}
