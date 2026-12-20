/* Egypt: shared army, without Syria's drone, watchtower and suicide vehicle. */
(function (root) {
  root.GAME_FACTIONS = root.GAME_FACTIONS || Object.create(null);
  root.GAME_FACTIONS.egypt = Object.freeze({
    id: 'egypt',
    name: 'Egypt',
    flagSvg: '<svg viewBox="0 0 300 200" xmlns="http://www.w3.org/2000/svg"><rect width="300" height="66.67" fill="#CE1126"/><rect y="66.67" width="300" height="66.67" fill="#fff"/><rect y="133.34" width="300" height="66.66" fill="#000"/><g fill="#C09300"><path d="M150 72c-5 0-8 4-8 8 0 3 2 6 5 7l-3 6c-9-2-17-8-23-16-2 12 3 22 14 28l-7 4c8 3 16 2 22-1v24h8V108c6 3 14 4 22 1l-7-4c11-6 16-16 14-28-6 8-14 14-23 16l-3-6c3-1 5-4 5-7 0-4-3-8-8-8z"/><path d="M135 140h30v6h-30z"/></g></svg>',
    deniedUnits: Object.freeze(['drone_soldier', 'suicide_car']),
    deniedBuildings: Object.freeze(['watchtower', 'wire'])
  });
})(window);
