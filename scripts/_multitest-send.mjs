import nodemailer from 'nodemailer'
const transport = nodemailer.createTransport({
  host: 'smtp.qq.com', port: 465, secure: true,
  auth: { user: 'moneyflysubssr@qq.com', pass: 'pheyfsllnbzpcjci' },
  connectionTimeout: 30000, greetingTimeout: 20000, socketTimeout: 180000
})
const cases = [
  ['原图+手机壳 多格式测试 JPG', 'MT-jpg.jpg', 'image/jpeg'],
  ['原图+手机壳 多格式测试 PNG', 'MT-png.png', 'image/png'],
  ['原图+手机壳 多格式测试 PDF', 'MT-pdf.pdf', 'application/pdf'],
  ['原图+手机壳 多格式测试 ZIP', 'MT-zip.zip', 'application/zip'],
  ['原图+手机壳 多格式测试 CDR', 'MT-cdr.cdr', 'application/octet-stream'],
  ['原图+手机壳 多格式测试 SVG', 'MT-svg.svg', 'image/svg+xml'],
  ['原图+手机壳 同名覆盖测试 JPG', 'MT-jpg.jpg', 'image/jpeg'],
  ['原图+手机壳 大 TIF 35MB 测试', 'MT-tif35.tif', 'image/tiff']
]
for (const [subject, file, mime] of cases) {
  const info = await transport.sendMail({
    from: 'moneyflysubssr@qq.com',
    to: 'moneyflysubssr@gmail.com',
    subject,
    text: `多格式测试：${file}`,
    attachments: [{ filename: file, path: '/tmp/multitest/' + file, contentType: mime }]
  })
  console.log('SENT:', subject)
  await new Promise(r => setTimeout(r, 2000))
}
