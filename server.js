const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const crypto = require('crypto');
require('dotenv').config();

const app = express();

// Middleware
app.use(cors());
app.use(express.json());

// Database configuration
const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'king_music_admin',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
};

const pool = mysql.createPool(dbConfig);

// Master key for unlock code generation (change this to something secure)
const MASTER_KEY = process.env.MASTER_KEY || 'king-music-secret-2024';

// Generate unlock code
function generateUnlockCode(customerId, trackId) {
    const data = `${customerId}:${trackId}:${MASTER_KEY}`;
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    const code = hash.substring(0, 16).toUpperCase();
    
    // Format as KING-XXXX-XXXX-XXXX
    return `KING-${code.substring(0, 4)}-${code.substring(4, 8)}-${code.substring(8, 12)}`;
}

// Initialize database
async function initializeDatabase() {
    const connection = await mysql.createConnection(dbConfig);
    
    try {
        // Create requests table
        await connection.execute(`
            CREATE TABLE IF NOT EXISTS unlock_requests (
                id VARCHAR(36) PRIMARY KEY,
                customerName VARCHAR(255) NOT NULL,
                phone VARCHAR(20) NOT NULL,
                trackName VARCHAR(255) NOT NULL,
                trackId VARCHAR(36) NOT NULL,
                paymentRef VARCHAR(100) NOT NULL,
                status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
                unlockCode VARCHAR(50),
                createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                approvedAt TIMESTAMP NULL,
                INDEX idx_status (status),
                INDEX idx_phone (phone)
            )
        `);

        // Create purchase history table
        await connection.execute(`
            CREATE TABLE IF NOT EXISTS purchase_history (
                id VARCHAR(36) PRIMARY KEY,
                customerId VARCHAR(36) NOT NULL,
                trackName VARCHAR(255) NOT NULL,
                trackId VARCHAR(36) NOT NULL,
                date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (customerId) REFERENCES unlock_requests(id)
            )
        `);

        console.log('✅ Database initialized successfully');
    } catch (error) {
        console.error('Database initialization error:', error);
    } finally {
        await connection.end();
    }
}

// API Routes

// Get all requests
app.get('/api/requests', async (req, res) => {
    try {
        const connection = await pool.getConnection();
        
        const [requests] = await connection.execute(`
            SELECT * FROM unlock_requests 
            ORDER BY createdAt DESC
        `);

        // Get purchase history for each request
        for (let req of requests) {
            const [history] = await connection.execute(
                'SELECT trackName, date FROM purchase_history WHERE customerId = ?',
                [req.id]
            );
            req.purchaseHistory = history;
        }

        connection.release();
        
        res.json({ requests });
    } catch (error) {
        console.error('Error fetching requests:', error);
        res.status(500).json({ error: 'Failed to fetch requests' });
    }
});

// Get single request
app.get('/api/request/:id', async (req, res) => {
    try {
        const connection = await pool.getConnection();
        
        const [requests] = await connection.execute(
            'SELECT * FROM unlock_requests WHERE id = ?',
            [req.params.id]
        );

        if (requests.length === 0) {
            connection.release();
            return res.status(404).json({ error: 'Request not found' });
        }

        const request = requests[0];
        
        const [history] = await connection.execute(
            'SELECT trackName, date FROM purchase_history WHERE customerId = ?',
            [request.id]
        );
        request.purchaseHistory = history;

        connection.release();
        
        res.json(request);
    } catch (error) {
        console.error('Error fetching request:', error);
        res.status(500).json({ error: 'Failed to fetch request' });
    }
});

// Create new request (called from mobile app)
app.post('/api/create-request', async (req, res) => {
    const { customerName, phone, trackName, trackId, paymentRef } = req.body;

    if (!customerName || !phone || !trackName || !trackId || !paymentRef) {
        return res.status(400).json({ error: 'Missing required fields' });
    }

    try {
        const connection = await pool.getConnection();
        const requestId = crypto.randomUUID();

        await connection.execute(
            `INSERT INTO unlock_requests 
            (id, customerName, phone, trackName, trackId, paymentRef, status) 
            VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
            [requestId, customerName, phone, trackName, trackId, paymentRef]
        );

        // Add to purchase history
        const historyId = crypto.randomUUID();
        await connection.execute(
            `INSERT INTO purchase_history 
            (id, customerId, trackName, trackId) 
            VALUES (?, ?, ?, ?)`,
            [historyId, requestId, trackName, trackId]
        );

        connection.release();
        
        res.json({ 
            success: true, 
            requestId,
            message: 'Request created successfully. Awaiting admin approval.' 
        });
    } catch (error) {
        console.error('Error creating request:', error);
        res.status(500).json({ error: 'Failed to create request' });
    }
});

// Approve request and generate unlock code
app.post('/api/approve-request', async (req, res) => {
    const { requestId } = req.body;

    if (!requestId) {
        return res.status(400).json({ error: 'Missing requestId' });
    }

    try {
        const connection = await pool.getConnection();

        const [requests] = await connection.execute(
            'SELECT * FROM unlock_requests WHERE id = ?',
            [requestId]
        );

        if (requests.length === 0) {
            connection.release();
            return res.status(404).json({ error: 'Request not found' });
        }

        const request = requests[0];
        const unlockCode = generateUnlockCode(request.id, request.trackId);

        await connection.execute(
            `UPDATE unlock_requests 
            SET status = 'approved', unlockCode = ?, approvedAt = NOW() 
            WHERE id = ?`,
            [unlockCode, requestId]
        );

        connection.release();

        res.json({ 
            success: true, 
            unlockCode,
            message: 'Request approved and code generated' 
        });
    } catch (error) {
        console.error('Error approving request:', error);
        res.status(500).json({ error: 'Failed to approve request' });
    }
});

// Reject request
app.post('/api/reject-request', async (req, res) => {
    const { requestId } = req.body;

    if (!requestId) {
        return res.status(400).json({ error: 'Missing requestId' });
    }

    try {
        const connection = await pool.getConnection();

        await connection.execute(
            'UPDATE unlock_requests SET status = ? WHERE id = ?',
            ['rejected', requestId]
        );

        connection.release();

        res.json({ 
            success: true, 
            message: 'Request rejected' 
        });
    } catch (error) {
        console.error('Error rejecting request:', error);
        res.status(500).json({ error: 'Failed to reject request' });
    }
});

// Verify unlock code (called from mobile app)
app.post('/api/verify-code', async (req, res) => {
    const { code, customerId, trackId } = req.body;

    if (!code || !customerId || !trackId) {
        return res.status(400).json({ error: 'Missing required fields' });
    }

    try {
        const expectedCode = generateUnlockCode(customerId, trackId);

        if (code === expectedCode) {
            res.json({ 
                valid: true, 
                message: 'Code verified successfully' 
            });
        } else {
            res.status(401).json({ 
                valid: false, 
                message: 'Invalid unlock code' 
            });
        }
    } catch (error) {
        console.error('Error verifying code:', error);
        res.status(500).json({ error: 'Failed to verify code' });
    }
});

// Health check
app.get('/api/health', (req, res) => {
    res.json({ ok: true, timestamp: new Date().toISOString() });
});

// Start server
const PORT = process.env.PORT || 3000;

async function start() {
    try {
        // Initialize database
        await initializeDatabase();

        app.listen(PORT, () => {
            console.log(`✅ Admin Backend Server running on port ${PORT}`);
            console.log(`📍 API URL: http://localhost:${PORT}`);
            console.log(`🔐 Master Key: ${MASTER_KEY}`);
        });
    } catch (error) {
        console.error('Failed to start server:', error);
        process.exit(1);
    }
}

start();

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\n⏹️  Shutting down...');
    await pool.end();
    process.exit(0);
});
