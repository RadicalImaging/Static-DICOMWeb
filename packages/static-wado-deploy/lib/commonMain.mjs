/**
 * The deployments that a command acts on: those of `-d`, else the one marked `default: true`,
 * else the only one. Never takes several deployments without an instruction (CLI-U8).
 * @param {Object} config
 * @param {string} name - Group name; only a deployment with this group can be used
 * @param {Object} options - Command options
 * @returns {Object[]}
 */
export function selectDeployments(config, name, options) {
  const requested = options.deployments;
  if (!config.deployments && !requested) return [config];

  const usable = (config.deployments ?? []).filter(it => it[`${name}Group`]);
  const names = usable.map(it => it.name).join(', ') || 'none';
  if (requested) {
    const unknown = requested.filter(it => !usable.some(deployment => deployment.name === it));
    if (unknown.length) {
      throw new Error(
        `No deployment with a ${name}Group has the name ${unknown.join(', ')}. Available: ${names}`
      );
    }
    return usable.filter(it => requested.includes(it.name));
  }
  if (!usable.length) throw new Error(`No deployment has a ${name}Group`);
  // A default without the group must not make the command use a different deployment
  const hasDefault = config.deployments.some(it => it.default === true);
  const selected = hasDefault ? usable.filter(it => it.default === true) : usable;
  if (selected.length !== 1) {
    throw new Error(
      `Specify -d <name>, or mark one deployment with "default: true". Available: ${names}`
    );
  }
  return selected;
}

export default function commonMain(config, name, options, storeF) {
  const { deployPlugin } = config;
  const selected = selectDeployments(config, name, options);
  console.log(
    `Using ${name}Group of`,
    selected.map(it => it.name ?? 'the configuration').join(', ')
  );
  return Promise.all(selected.map(deployment => storeF(deployment, name, options, deployPlugin)));
}
