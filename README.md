# ♻️ CycleGrid - Backend
 
REST API for the Smart Waste Collection & Recycling Platform
 
## 🔗 Links
 
| Name | Link |
|---|---|
| Live Website | [Click here](https://cycle-grid-frontend.vercel.app) |
| Front-end Repo | [Click here](https://github.com/Habib1127/Cycle-Grid---Frontend) |
| Back end Website | [Click here](https://cycle-grid-backend.onrender.com) |

 
## 📖 About
 
This server handles login, user roles, pickup requests, payments, recycling records, notifications and the AI assistant.
 
## 🛠️ Tech Stack
 
| Tool | Use |
|---|---|
| Node.js and Express | Server |
| TypeScript | Language |
| MongoDB and Mongoose | Database |
| Better Auth (JWT) | Login and security |
| Stripe | Payment |
| Gemini API | AI assistant |
| Cloudinary | Image upload |
| Zod | Validation |
 
## 🔄 Request Flow
 
`REQUESTED → APPROVED → SCHEDULED → COLLECTED → AWAITING_PAYMENT → PAID → COMPLETED`
 
A request can also be `REJECTED` or `CANCELLED`.
 
## 📡 Main API Routes
 
| Method | Route | Use |
|---|---|---|
| POST | `/api/auth/register` | Create customer account |
| POST | `/api/auth/login` | Login |
| GET | `/api/categories` | Waste categories |
| GET | `/api/areas` | Service areas |
| GET, POST | `/api/requests` | View or create requests |
| PATCH | `/api/requests/:id/approve` | Admin approves |
| PATCH | `/api/requests/:id/schedule` | Operator schedules |
| PATCH | `/api/requests/:id/collect` | Record actual weight |
| PATCH | `/api/requests/:id/finalize-fee` | Calculate final fee |
| POST | `/api/payments/create-session` | Start payment |
| POST | `/api/payments/verify-stripe` | Verify payment |
| PATCH | `/api/requests/:id/recycle` | Save recycling data |
| PATCH | `/api/requests/:id/complete` | Complete request |
| POST | `/api/ai/chat` | AI assistant |
 
Private routes need `Authorization: Bearer <token>`.
 
## 🚀 Run Locally
 
```bash
npm install
cp .env.example .env
npm run seed
npm run dev
```
 
The server runs on `http://localhost:3000`.
 
## 🔑 Environment Variables
 
| Name | Use |
|---|---|
| `MONGODB_URI`, `MONGODB_DB_NAME` | Database |
| `BETTER_AUTH_SECRET` | Login security |
| `JWT_SECRET` | Payment signing |
| `APP_URL` | Backend URL |
| `FRONTEND_ORIGIN` | Frontend URL |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | First admin account |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google login |
| `STRIPE_SECRET_KEY` | Payment |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | AI assistant |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Image upload |
 