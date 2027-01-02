require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const express = require("express");
const app = express();
// Render terminates client traffic at its proxy before forwarding to Express.
// Trust the single proxy hop so express-rate-limit can safely read req.ip.
app.set("trust proxy", 1);
const mongoose = require("mongoose");
// Authentication waits for database readiness in routes/auth.js. Preserve the
// existing Mongoose defaults for unrelated Analytics and Studio models.
const { connectDatabase } = require("../services/database");
const { initializeSplunkTrainingStore, usesSupabaseTrainingStore } = require("../services/splunkTrainingStore");
const bodyParser = require("body-parser");
// Webhook MUST come before JSON parsing


const corsMiddleware = require("../middleware/cors");
const { csrfProtection } = require("../middleware/sessionCookie");
const dashboardroutes = require("../routes/dashboard.js");
const authroutes = require("../routes/auth.js");
const sessionRoutes = require("../routes/session.js");
const pagesroutes = require("../routes/pages.js");
const uploadsroutes = require('../routes/file.js')
const adminroutes = require("../routes/adminroutes.js");
const stockQuizRoutes = require("../routes/stockQuizzes.js");
const Paypal = require("@paypal/checkout-server-sdk");
const Middleware = require("../middleware/auth");
const paypal = require("@paypal/checkout-server-sdk");
const splunkLabRoutes = require("../routes/splunkLab.js");
const cookiesMiddleware = require("../middleware/requestCookies");
const Payment = require("../model/payment.js");
const skillLabRoutes = require("../routes/skillLab.js");
const skillLabWorkplaceRoutes = require("../routes/skillLabWorkplace.js");
const marketDataRoutes = require("../routes/marketData.js");

const orientationFeedbackRouter = require("../routes/orientationFeedback");


// const jobsRoutes = require("../routes/jobs.js");
const createJobsRouter = require("../routes/jobs.js");
const Stripe = require("stripe");
// const paymentstripe = require('../routes/payment.js')

const {
  checkoutRouter,
  webhookRouter,
} = require("../routes/payment.js");

app.use("/api/payment/webhook", webhookRouter);

const { createMonitoringRoutes, monitoringError, startMonitoringRetention } = require('../routes/monitoring');
const monitoringRoutes = createMonitoringRoutes();
app.use('/otlp', monitoringRoutes.ingestion);
// Management has its own small body limit; other services keep their existing parser.
app.use('/api/monitoring', express.json({ limit: '16kb' }), (error, req, res, next) => monitoringError(error, req, res, next));

app.use('/api/linux-lab', express.json({ limit: '1mb' })); // File editor; unrelated routes keep their existing limit.
app.use(bodyParser.json()); // application/json
var cookieParser = require("cookie-parser");
const path = require("path");
const CronJob = require("cron").CronJob;
const { attachRealtimeMarketData } = require("../services/realtimeMarketDataService");
app.use("/uploads", express.static(path.join(__dirname, "..","uploads")));
// app.use("/uploads", express.static(path.join(__dirname, "uploads")));
console.log("Serving uploads from:", path.join(__dirname,  "..","uploads"));

connectDatabase()
  .then(() => console.log("Account database connected."))
  .catch(() => console.error("Account database unavailable. Check DATABASE_URL, MongoDB network access, and DNS. Authentication requests will retry the connection."));

if (usesSupabaseTrainingStore() || process.env.SPLUNK_TRAINING_DATABASE_URL) {
  const trainingStoreName = usesSupabaseTrainingStore() ? "Supabase" : "MongoDB";
  initializeSplunkTrainingStore()
    .then(() => console.log(`Splunk training store connected (${trainingStoreName}).`))
    .catch(() => console.error(`Splunk training store connection failed (${trainingStoreName}); catalog and search remain unavailable.`));
}

app.use(cookieParser());
app.set("cookie.sameSite", "Strict"); // Applies only to legacy cookies; auth cookies set explicit options.
app.use(cookiesMiddleware());

app.use(corsMiddleware);
app.use(csrfProtection);

app.use('/api/monitoring', monitoringRoutes.management);

app.use("/api/orientation-feedback", orientationFeedbackRouter);

app.use("/api/splunk-lab", splunkLabRoutes);
app.use("/api/splunk-alerts", require("../routes/splunkAlerts"));
app.use("/api/market-data", marketDataRoutes);
app.use('/api/linux-lab', require('../routes/linuxLab').createLinuxLabRouter());
app.use('/api/linux-course', require('../routes/linuxCourse'));
app.use('/api/lessons', require('../routes/lessons'));
// app.use("/api/jobs", jobsRoutes);
app.use(
  "/api/jobs",
  createJobsRouter({
    getCollection: () =>
      mongoose.connection.readyState === 1
        ? mongoose.connection.db.collection("career_jobs_cache")
        : null,
  })
);
app.use("/api/options", require("../routes/options").createOptionsRouter());
app.use("/api", pagesroutes);
app.use("/api", dashboardroutes);
app.use("/api", sessionRoutes);
app.use("/api/student-chat", require("../routes/studentChat"));
app.use('/api/quiz-attempts', require('../routes/quizAttempts')); // Mobile app Splunk exams.
app.use('/api/stock-quiz-attempts', require('../routes/stockQuizAttempts')); // Mobile app Stocks quizzes.
app.use("/api", stockQuizRoutes);
app.use("/api", require("../routes/learningInsights"));
app.use("/api", require("../routes/productionInsights")());
app.use("/api", authroutes);
app.use("/api/payment", checkoutRouter);
// app.use("/api/payment", paymentstripe)
app.use("/api", adminroutes);
app.use('/api',uploadsroutes)

app.use("/api/skill-lab", skillLabWorkplaceRoutes);
app.use("/api/skill-lab", skillLabRoutes);


function get_access_token() {
  const auth = `${client_id}:${client_secret}`;
  const data = "grant_type=client_credentials";
  return fetch(endpoint_url + "/v1/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${Buffer.from(auth).toString("base64")}`,
    },
    body: data,
  })
    .then((res) => res.json())
    .then((json) => {
      return json.access_token;
    })
    .catch((err) => console.log(err.message));
}
const environment = process.env.ENVIRONMENT || "sandbox";
const client_id = process.env.CLIENT_ID;
const client_secret = process.env.CLIENT_SECRET;
const endpoint_url =
  environment === "sandbox"
    ? "https://api-m.sandbox.paypal.com"
    : "https://api-m.paypal.com";
const { PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PORT = 8888 } = process.env;
const base = "https://api-m.sandbox.paypal.com";


//           

const generateAccessToken = async () => {
  try {
    if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
      throw new Error("MISSING_API_CREDENTIALS");
    }
    const auth = Buffer.from(
      PAYPAL_CLIENT_ID + ":" + PAYPAL_CLIENT_SECRET
    ).toString("base64");
    const response = await fetch(`${base}/v1/oauth2/token`, {
      method: "POST",
      body: "grant_type=client_credentials",
      headers: {
        Authorization: `Basic ${auth}`,
      },
    });

    const data = await response.json();
    return data.access_token;
  } catch (error) {
    console.error("Failed to generate Access Token:", error);
  }
};
/// new one below
// /**
//  * Create an order to start the transaction.
//  * @see https://developer.paypal.com/docs/api/orders/v2/#orders_create
//  */

let mainPrice = 0;
let mainCourseName = "";
let mainStudentName = "";
const createOrder = async (cart) => {
  // use the cart information passed from the front-end to calculate the purchase unit details
  console.log(
    "shopping cart information passed from the frontend createOrder() callback:",
    cart
  );
  // console.log(cart)
  const accessToken = await generateAccessToken();
  const url = `${base}/v2/checkout/orders`;

  cart.forEach((item) => {
    // console.log(item.studentName, item.price, item.courseName);
    mainCourseName = [item.courseName];
    mainStudentName = item.studentName;
    mainPrice += item.price;
    console.log(mainCourseName, mainStudentName, mainPrice);
  });
  const payload = {
    intent: "CAPTURE",
    purchase_units: [
      {
        amount: {
          currency_code: "USD",
          // value: mainPrice,
          value: 1.0,
          studentName: mainStudentName,
          courseName:"Linux"
          // courseName: mainCourseName,
          // total,               // come from the frontend
        },
      },
    ],
  };

  const response = await fetch(url, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      // Uncomment one of these to force an error for negative testing (in sandbox mode only). Documentation:
      // https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
      // "PayPal-Mock-Response": '{"mock_application_codes": "MISSING_REQUIRED_PARAMETER"}'
      // "PayPal-Mock-Response": '{"mock_application_codes": "PERMISSION_DENIED"}'
      // "PayPal-Mock-Response": '{"mock_application_codes": "INTERNAL_SERVER_ERROR"}'
    },
    method: "POST",
    body: JSON.stringify(payload),
  });

  return handleResponse(response);
};

/**
 * Capture payment for the created order to complete the transaction.
 * @see https://developer.paypal.com/docs/api/orders/v2/#orders_capture
 */
const captureOrder = async (orderID) => {
  const accessToken = await generateAccessToken();
  const url = `${base}/v2/checkout/orders/${orderID}/capture`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      // Uncomment one of these to force an error for negative testing (in sandbox mode only). Documentation:
      // https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
      // "PayPal-Mock-Response": '{"mock_application_codes": "INSTRUMENT_DECLINED"}'
      // "PayPal-Mock-Response": '{"mock_application_codes": "TRANSACTION_REFUSED"}'
      // "PayPal-Mock-Response": '{"mock_application_codes": "INTERNAL_SERVER_ERROR"}'
    },
  });

  return handleResponse(response);
};

async function handleResponse(response) {
  try {
    const jsonResponse = await response.json();
    return {
      jsonResponse,
      httpStatusCode: response.status,
    };
  } catch (err) {
    const errorMessage = await response.text();
    throw new Error(errorMessage);
  }
}

app.post("/api/orders", async (req, res) => {
  try {
    // use the cart information passed from the front-end to calculate the order amount detals
    const { cart } = req.body;
    const { jsonResponse, httpStatusCode } = await createOrder(cart);
    res.status(httpStatusCode).json(jsonResponse);
  } catch (error) {
    console.error("Failed to create order:", error);
    res.status(500).json({ error: "Failed to create order." });
  }
});

app.post("/api/orders/:orderID/capture", async (req, res) => {
  try {
    const { orderID } = req.params;
    const { jsonResponse, httpStatusCode } = await captureOrder(orderID);
    //now it time to store the data from the frontend to the database  and make the payment to paypal ;
    if (httpStatusCode === 201 || httpStatusCode === 200) {
      let db = new Database();
      let userId = db.getUserFromToken(req.token);
      let order = {
        Order: new Date(),
        UserId: userId._id,
        Products: jsonResponse.purchase_units[0].description,
        Amount: jsonResponse.purchase_units[0].amount.value,
        Status: "In Process",
      };
      const { studentName, courseName, payment_mode, payment_id, price } =
        req.body;
      try {
        const paymentuser = await Payment.create({
          studentName: jsonResponse.purchase_units[0].amount.studentName,
          // courseName: jsonResponse.purchase_units[0].amount.courseName,
          courseName: jsonResponse.purchase_units[0].amount.courseName,
          payment_id: orderID,
          payment_mode: payment_mode,
          price: jsonResponse.purchase_units[0].amount.value,
        });
        res.status(201).json({
          data: paymentuser,
          message: "payment created well!!!!!!",
        });

        console.log(paymentuser, "finished");
      } catch (err) {
        // making an error message to the frontend
        if (!err.statusCode) {
          err.statusCode = 500;
        }
        next(err);
        console.log(err.message);
      }
    }
    res.status(httpStatusCode).json(jsonResponse);
  } catch (error) {
    console.error("Failed to create order:", error);
    res.status(500).json({ error: "Failed to capture order." });
  }
});

// import OpenAI from "openai";
const OpenAI = require("openai").default;
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

app.post("/chat", async (req, res) => {
  try {
    const { message, mode } = req.body;

    if (!message) {
      return res.status(400).json({ error: "Message required" });
    }

    const systemPrompt = `
You are TO-AI Tutor.
You help students learn:
- Splunk
- Cybersecurity
- SIEM
- Incident Response
- Web security
- Backend development

Rules:
- Teach for education
- No illegal hacking instructions
- Explain clearly
- Give SPL queries if Splunk related
- Provide step-by-step learning guidance
- If dangerous request → refuse politely
    `;

    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: message }
      ],
      temperature: 0.4,
    });

    res.json({
      reply: completion.choices[0].message.content
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong" });
  }
});


/// genral error express
app.use((error, req, res, next) => {
  console.log(error.message);
  const status = error.statusCode || 500;
  const message = error.message;
  res.status(status).json({ message: message, error: "server error" });
});
const port = process.env.PORT || 8000;
const server = app.listen(port, '0.0.0.0', () => {
  console.log("SERVER IS RUNNING", port);
});
attachRealtimeMarketData(server);
const monitoringRetentionTimer = startMonitoringRetention();
server.once('close', () => clearInterval(monitoringRetentionTimer));
if (process.env.SPLUNK_ALERT_SCHEDULER_ENABLED === "true") {
  const scheduler = require("../services/splunkAlertScheduler").startAlertScheduler();
  server.once("close", () => clearInterval(scheduler));
}
// const port = 9000 || process.env.PORT;
// app.listen(port, () => {
//   console.log("SERVER IS RUNNING   " + port);
// });

module.exports = app;
