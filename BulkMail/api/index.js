const app = require('../Backend/index');

module.exports = (req, res) => {
  const apiPath = req.query?.path;
  if (typeof apiPath === 'string') req.url = `/api/${apiPath}`;
  app(req, res);
};
