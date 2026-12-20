/* ============================================================
   ملف الأصوات · SOUNDS FILE
   غيّر اسم أي ملف هنا، أو استبدل الملف نفسه في assets/audio/ بنفس الاسم.
   ضع كل ملفات الصوت داخل المجلد: assets/audio/
   الصيغة: مفتاح_داخل_الكود : 'اسم_الملف.wav'   // الوصف
   [مفعّل]  = يعمل الآن في اللعبة (كل الأصوات مفعّلة)
   (تتكرر) = صوت مستمر يعلو كلما اقتربت الوحدات من الكاميرا
   ============================================================ */
window.GAME_SOUNDS = {

  /* ---------- الموسيقى (تتكرر) ---------- */
  music: {
    menu:  'menu-music.wav',    // [مفعّل] موسيقى القائمة الرئيسية
    game:  'game-music.wav',    // [مفعّل] موسيقى المعركة الاحتياطية (إذا لم يوجد ملف الدولة)
    game_egypt: 'game-music-egypt.wav',  // [مفعّل] موسيقى المعركة عند اللاعب الذي يلعب بمصر
    game_syria: 'game-music-syria.wav',  // [مفعّل] موسيقى المعركة عند اللاعب الذي يلعب بسوريا
    click: 'button-click.wav'   // [مفعّل] نقر الأزرار
  },

  /* ---------- مستوى موسيقى الدولة (تخرج كأنها من جهاز لاسلكي) ----------
     calm  = مستوى الصوت وقت الهدوء (0 إلى 1، كلما قلّ كان أخفض)
     battle = المستوى الأعلى وقت المعارك (زيادة بسيطة)
     fadeSeconds = كم ثانية بعد توقف القتال حتى يعود الصوت للهدوء */
  radio: { calm: 0.10, battle: 0.22, fadeSeconds: 6 },

  /* ---------- أصوات الجيش ---------- */
  army: {
    /* --- المشاة --- */
    rifle:           'rifle_shot.wav',        // [مفعّل] رصاص البندقية والرشاش
    sniper:          'sniper_shot.wav',       // [مفعّل] طلقة القناص
    rpg:             'rpg_launch.wav',        // [مفعّل] إطلاق القاذف RPG
    rpgImpact:       'rpg_impact.wav',        // [مفعّل] انفجار صاروخ القاذف
    mortar:          'mortar_fire.wav',       // [مفعّل] إطلاق الهاون
    mortarHit:       'mortar_impact.wav',     // [مفعّل] سقوط قذيفة الهاون

    /* --- الدبابة --- */
    tank:            'tank_fire.wav',         // [مفعّل] إطلاق قذيفة الدبابة
    tankHit:         'tank_impact.wav',       // [مفعّل] إصابة قذيفة الدبابة
    tankIdle:        'tank_idle.wav',         // [مفعّل] (تتكرر) الدبابة واقفة (محرك دائر)
    tankMove:        'tank_move.wav',         // [مفعّل] (تتكرر) محرك الدبابة وهي تمشي
    tankTracks:      'tank_tracks.wav',       // [مفعّل] (تتكرر) صوت جنازير الدبابة وهي تمشي (مع tank_move)

    /* --- المركبات --- */
    engine:          'engine_idle.wav',       // [مفعّل] (تتكرر) محرك مركبة واقفة
    move:            'engine_move.wav',       // [مفعّل] (تتكرر) محرك مركبة تتحرك
    rocket:          'rocket_launch.wav',     // [مفعّل] إطلاق صاروخ الراجمة
    rocketImpact:    'rocket_impact.wav',     // [مفعّل] سقوط صاروخ الراجمة
    apcEngine:       'apc_engine.wav',        // [مفعّل] محرك ناقلة الجنود
    apcFire:         'apc_machinegun.wav',    // [مفعّل] رشاش الناقلة
    transportLoad:   'transport_load.wav',    // [مفعّل] صعود الجنود للناقلة
    transportUnload: 'transport_unload.wav',  // [مفعّل] نزول الجنود من الناقلة
    suicideEngine:   'suicide_engine.wav',    // [مفعّل] محرك السيارة المفخخة
    suicideBlast:    'suicide_blast.wav',     // [مفعّل] انفجار السيارة المفخخة

    /* --- المسيّرة والمضاد --- */
    drone:           'drone_launch.wav',      // [مفعّل] إطلاق المسيّرة
    droneHit:        'drone_explosion.wav',   // [مفعّل] انفجار المسيّرة
    aa:              'anti_air_fire.wav',     // [مفعّل] صاروخ المضاد للطيران

    /* --- الطيران --- */
    heliGun:         'heli_machinegun.wav',   // [مفعّل] رشاش المروحية
    heliRotor:       'heli_rotor.wav',        // [مفعّل] (تتكرر) مروحة المروحية
    migMissile:      'mig_missile.wav',       // [مفعّل] صاروخ الميغ
    migEngine:       'mig_engine.wav',        // [مفعّل] (تتكرر) محرك الميغ
    migAfterburner:  'mig_afterburner.wav',   // [مفعّل] محرك الميغ أثناء الطيران

    /* --- الانفجارات --- */
    smallBoom:       'explosion_small.wav',   // [مفعّل] انفجار صغير (جندي، رصاص)
    largeBoom:       'explosion_large.wav',   // [مفعّل] انفجار كبير (مبنى، دبابة، قصف)
    building:        'building_destroy.wav',  // [مفعّل] هدم مبنى

    /* --- التحالف والبناء --- */
    parachuteOpen:   'parachute_open.wav',    // [مفعّل] فتح المظلة
    coalitionMissile:'coalition_missile.wav', // [مفعّل] صاروخ التحالف أثناء السقوط
    buildingComplete:'building_complete.wav', // [مفعّل] اكتمال بناء مبنى
    unitReady:       'unit_ready.wav',        // [مفعّل] وحدة جاهزة
    ui:              'ui_click.wav'           // [مفعّل] نقر الواجهة داخل المعركة
  }
};
