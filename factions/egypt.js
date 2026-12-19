/* Egypt: shared army, without Syria's drone, watchtower and suicide vehicle. */
(function (root) {
  root.GAME_FACTIONS = root.GAME_FACTIONS || Object.create(null);
  root.GAME_FACTIONS.egypt = Object.freeze({
    id: 'egypt',
    name: 'Egypt',
    flagSvg: '<svg viewBox="0 0 300 200" xmlns="http://www.w3.org/2000/svg"><rect width="300" height="66.67" fill="#CE1126"/><rect y="66.67" width="300" height="66.67" fill="#fff"/><rect y="133.34" width="300" height="66.66" fill="#000"/><path d="M150 78l-12 12-18-4 8 18 12-2 2 22 8-7 8 7 2-22 12 2 8-18-18 4z" fill="#C09300"/></svg>',
    deniedUnits: ['drone_soldier', 'suicide_car', 'technical'],
    deniedBuildings: ['watchtower']
  });
})(window);
