export default (config: any) => {
  const watch = config.server?.watch ?? {};

  return {
    ...config,
    server: {
      ...config.server,
      watch: {
        ...watch,
        // Sous Windows, le watcher de Vite verrouille les dossiers qu'il surveille. Strapi ne peut alors
        // plus renommer sa sauvegarde temporaire, et la suppression d'un content-type échoue (EPERM).
        ignored: [watch.ignored ?? [], '**/src/api/.backup/**'].flat(),
      },
    },
  };
};
