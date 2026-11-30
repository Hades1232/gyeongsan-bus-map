import { dispatchApiRequest } from '../../lib/apiHandler.mjs';
export default async function handler(req, res) {
  return dispatchApiRequest(req, res, '/api/buses/nearby-stops');
}
