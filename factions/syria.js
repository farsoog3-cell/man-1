/* Syria: shared army with Syria-specific access to drone, watchtower and suicide vehicle. */
(function (root) {
  root.GAME_FACTIONS = root.GAME_FACTIONS || Object.create(null);
  root.GAME_FACTIONS.syria = Object.freeze({
    id: 'syria',
    name: 'Syria',
    flagSvg: '<svg viewBox="0 0 300 200" xmlns="http://www.w3.org/2000/svg"><rect width="300" height="66.67" fill="#007A3D"/><rect y="66.67" width="300" height="66.67" fill="#fff"/><rect y="133.34" width="300" height="66.66" fill="#000"/><g fill="#CE1126"><path d="M75 78l5 14 15 0-12 9 5 15-13-9-13 9 5-15-12-9h15z"/><path d="M150 78l5 14 15 0-12 9 5 15-13-9-13 9 5-15-12-9h15z"/><path d="M225 78l5 14 15 0-12 9 5 15-13-9-13 9 5-15-12-9h15z"/></g></svg>',
    deniedUnits: Object.freeze([]),
    deniedBuildings: Object.freeze(['cannon', 'aa', 'wire'])
  });
})(window);
