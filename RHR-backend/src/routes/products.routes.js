const express    = require('express');
const router     = express.Router();
const ctrl       = require('../controllers/products.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { isAdmin }      = require('../middleware/role.middleware');

router.get('/',              authenticate, ctrl.getProducts);
router.get('/reports/stock', authenticate, isAdmin, ctrl.getStockReport);
router.get('/deleted',       authenticate, isAdmin, ctrl.getDeletedProducts);
router.get('/:id',           authenticate, ctrl.getProductById);
router.post('/',           authenticate, isAdmin, ctrl.createProduct);
router.put('/:id',         authenticate, isAdmin, ctrl.updateProduct);
router.patch('/:id/stock', authenticate, isAdmin, ctrl.updateStock);
router.post('/:id/stock-add', authenticate, isAdmin, ctrl.addStock);
router.get('/:id/stock-history', authenticate, isAdmin, ctrl.getStockHistory);
router.delete('/:id',      authenticate, isAdmin, ctrl.deleteProduct);

module.exports = router;
