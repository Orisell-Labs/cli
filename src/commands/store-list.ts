import { connectSignedIn, type Context } from '../lib/context.js';
import { clean } from '../lib/output.js';

export async function storeList(context: Context): Promise<void> {
  const { out } = context;
  const { api, server } = await connectSignedIn(context);
  const stores = await api.stores(context.signal);
  if (stores.length === 0) {
    out.line('You have no test stores yet.');
    out.line(`Make one at ${server}/developers/sandboxes`);
    return;
  }
  const width = Math.max(...stores.map((store) => clean(store.slug).length));
  for (const store of stores) {
    out.line(`${clean(store.slug).padEnd(width)}  ${clean(store.name)}`);
  }
}
