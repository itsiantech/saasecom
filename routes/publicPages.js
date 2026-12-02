const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/pagePublic");

// gate runs for every route — the pages module off means 404.
router.use(ctrl.pageGate);

router.get("/", ctrl.listPublished);
router.get("/:slug", ctrl.getPage);

module.exports = router;
