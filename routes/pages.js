const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/pageController");
const { makeImageUpload, singleImage, finalizeImage } = require("../middleware/upload");
const { auth, requireAdmin } = require("../middleware/auth");
const requireTenant = require("../middleware/requireTenant");
const { requireFeature } = require("../lib/features");

const imageUpload = makeImageUpload({ maxBytes: 20 * 1024 * 1024 });

// Storefront reads go through /api/public/pages — this router is panel only.
router.use(requireTenant, auth, requireAdmin, requireFeature("pages"));

// "/bulk" and "/upload" are declared before "/:id" so they are not shadowed
// by the id routes.
router.get("/", ctrl.list);
router.post("/", singleImage(imageUpload, "image"), finalizeImage(), ctrl.create);
router.post("/bulk", ctrl.bulk);
router.post("/upload", singleImage(imageUpload, "image"), finalizeImage(), ctrl.upload);

router.get("/:id", ctrl.getOne);
router.put("/:id", singleImage(imageUpload, "image"), finalizeImage(), ctrl.update);
router.patch("/:id/restore", ctrl.restore);

router.delete("/:id", ctrl.softDelete);
router.delete("/:id/permanent", ctrl.permanentDelete);

module.exports = router;
